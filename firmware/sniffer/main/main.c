// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 LC Linkous
//
// espsdr-web sniffer: the chip's own Wi-Fi, BLE and 802.15.4 receivers
// reporting the frames they hear, one text line each, so the SDR decoders can
// be checked against a receiver that is known to work.
//
// Written from scratch on ESP-IDF's public APIs. Nothing here comes from
// ESP-SDR; see firmware/PROVENANCE.md. It never transmits a frame of its own:
// Wi-Fi is in monitor mode, BLE scanning is passive, 802.15.4 is receive-only
// with acknowledgements off.
//
// One radio listens at a time (the chip has one). The receive callbacks only
// copy the frame into a queue; one task turns queued frames into lines. When
// the air is busier than the USB link, frames are counted as dropped, not
// delayed. Serial protocol: handle_line() and firmware/sniffer/README.md.
#include <inttypes.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "driver/usb_serial_jtag.h"
#include "esp_event.h"
#include "esp_idf_version.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "nvs_flash.h"
#include "sdkconfig.h"
#include "soc/soc_caps.h"

#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"

// The SOC_* capability macros are only defined on chips that have the feature,
// so they cannot be used in ordinary C expressions: these always exist.
#if SOC_IEEE802154_SUPPORTED
#include "esp_coexist.h"
#include "esp_ieee802154.h"
#define HAVE_Z154 1
#else
#define HAVE_Z154 0
#endif
#if SOC_WIFI_SUPPORT_5G
#define HAVE_WIFI5 1
#else
#define HAVE_WIFI5 0
#endif

#ifndef XW_BUILD_REV
#define XW_BUILD_REV "unknown"
#endif
#define XW_SNIFF_VERSION 1
#define SNAP_MAX 256                  // most bytes of one frame ever reported
#define QUEUE_LEN 24

typedef enum { MODE_OFF, MODE_WIFI, MODE_BLE, MODE_Z154 } sniff_mode_t;
typedef struct {
    uint8_t kind;                     // 'W', 'B' or 'Z'
    uint8_t channel;
    int8_t rssi;
    uint8_t a, b;                     // W: PHY rate code, receive state. B: advertising event type, address type. Z: LQI, 0.
    uint16_t len;                     // the frame's full length on the air
    uint16_t kept;                    // bytes in data[]
    int64_t t_us;                     // this board's clock when the frame was handed to us
    uint8_t data[SNAP_MAX];
} frame_t;

static sniff_mode_t mode = MODE_OFF;
static unsigned channel;              // Wi-Fi or 802.15.4 channel being listened to
static unsigned snap = 64;            // bytes of each frame to report
static bool only_ours;                // FILTER XW: report only signal source packets
static QueueHandle_t frames;
static volatile uint32_t seen, dropped, reported, filtered;
static int last_err;

// ---- serial ----
static SemaphoreHandle_t out_lock;    // the console task and the frame task both write lines
static void put(const char *line, int n)
{
    xSemaphoreTake(out_lock, portMAX_DELAY);
    usb_serial_jtag_write_bytes(line, n, pdMS_TO_TICKS(200));
    xSemaphoreGive(out_lock);
}
static void say(const char *fmt, ...)
{
    char line[400];
    va_list ap; va_start(ap, fmt);
    int n = vsnprintf(line, sizeof line - 1, fmt, ap);
    va_end(ap);
    if (n < 0) return;
    if (n > (int)sizeof line - 2) n = sizeof line - 2;
    line[n++] = '\n';
    put(line, n);
}

// Is this one of the signal source's packets? (firmware/sigsrc/main/xw_proto.h)
static bool is_ours(const frame_t *f)
{
    const uint8_t *d = f->data;
    if (f->kind == 'W') return f->kept >= 16 && d[10] == 0x02 && d[11] == 0x58 && d[12] == 0x57;      // sender address 02:58:57:..
    if (f->kind == 'Z') return f->kept >= 9 && d[3] == 0x58 && d[4] == 0x57 && d[7] == 'X';            // PAN 0x5758, compact record
    for (int i = 6; i + 5 < f->kept; i++)                                                              // B: after the 6-byte address
        if (d[i] == 0xFF && d[i + 1] == 0xFF && d[i + 2] == 0xFF && d[i + 3] == 'X' && d[i + 4] == 'W') return true;
    return false;
}

static void push(frame_t *f, bool from_isr)
{
    seen++;
    if (only_ours && !is_ours(f)) { filtered++; return; }
    BaseType_t woke = pdFALSE;
    BaseType_t ok = from_isr ? xQueueSendFromISR(frames, f, &woke) : xQueueSend(frames, f, 0);
    if (ok != pdTRUE) dropped++;
    if (from_isr && woke == pdTRUE) portYIELD_FROM_ISR();
}

// One line per frame:  F <kind> <t_us> <channel> <rssi dBm> <a> <b> <length on air> <hex of the first bytes>
static void frame_task(void *arg)
{
    (void)arg;
    static frame_t f;
    static char line[64 + 2 * SNAP_MAX];
    static const char hex[] = "0123456789abcdef";
    for (;;) {
        if (xQueueReceive(frames, &f, portMAX_DELAY) != pdTRUE) continue;
        int n = snprintf(line, 64, "F %c %" PRId64 " %u %d %u %u %u ", f.kind, f.t_us, f.channel, f.rssi, f.a, f.b, f.len);
        for (unsigned i = 0; i < f.kept; i++) { line[n++] = hex[f.data[i] >> 4]; line[n++] = hex[f.data[i] & 15]; }
        line[n++] = '\n';
        put(line, n);
        reported++;
    }
}

// ---- Wi-Fi: monitor mode on one channel ----
static bool wifi_inited;
static void wifi_rx(void *buf, wifi_promiscuous_pkt_type_t type)
{
    if (mode != MODE_WIFI || type == WIFI_PKT_MISC) return;
    const wifi_promiscuous_pkt_t *p = buf;
    static frame_t f;                                           // only the Wi-Fi task calls this
    f.kind = 'W'; f.channel = (uint8_t)p->rx_ctrl.channel; f.rssi = (int8_t)p->rx_ctrl.rssi;
    f.a = (uint8_t)p->rx_ctrl.rate; f.b = (uint8_t)p->rx_ctrl.rx_state;
    f.len = (uint16_t)p->rx_ctrl.sig_len;
    f.kept = f.len < snap ? f.len : (uint16_t)snap;
    f.t_us = esp_timer_get_time();
    memcpy(f.data, p->payload, f.kept);
    push(&f, false);
}
static esp_err_t wifi_listen(unsigned ch)
{
    esp_err_t e;
    if (!wifi_inited) {
        esp_netif_init();
        esp_event_loop_create_default();
        wifi_init_config_t wc = WIFI_INIT_CONFIG_DEFAULT();
        if ((e = esp_wifi_init(&wc)) != ESP_OK) return e;
        esp_wifi_set_storage(WIFI_STORAGE_RAM);
        esp_wifi_set_mode(WIFI_MODE_NULL);
        if ((e = esp_wifi_start()) != ESP_OK) return e;
        esp_wifi_set_ps(WIFI_PS_NONE);
#if HAVE_WIFI5
        esp_wifi_set_band_mode(WIFI_BAND_MODE_AUTO);
#endif
        const wifi_promiscuous_filter_t filter = { .filter_mask = WIFI_PROMIS_FILTER_MASK_MGMT | WIFI_PROMIS_FILTER_MASK_DATA | WIFI_PROMIS_FILTER_MASK_CTRL };
        esp_wifi_set_promiscuous_filter(&filter);
        const wifi_promiscuous_filter_t ctrl = { .filter_mask = WIFI_PROMIS_CTRL_FILTER_MASK_ALL };
        esp_wifi_set_promiscuous_ctrl_filter(&ctrl);
        esp_wifi_set_promiscuous_rx_cb(wifi_rx);
        wifi_inited = true;
    }
    if ((e = esp_wifi_set_promiscuous(true)) != ESP_OK) return e;
    return esp_wifi_set_channel((uint8_t)ch, WIFI_SECOND_CHAN_NONE);
}
static void wifi_quiet(void) { if (wifi_inited) esp_wifi_set_promiscuous(false); }

// ---- BLE: passive scanning, every advertisement reported (no duplicate filtering) ----
static bool ble_inited, ble_synced;
static uint8_t ble_addr_type;
static int ble_event(struct ble_gap_event *ev, void *arg)
{
    (void)arg;
    if (ev->type != BLE_GAP_EVENT_DISC || mode != MODE_BLE) return 0;
    static frame_t f;                                           // only the NimBLE host task calls this
    // Rebuilt as the body of the advertising PDU: the 6-byte address, then the data. The radio does not
    // say which of channels 37, 38, 39 it was heard on, so the channel is 0.
    const unsigned all = 6u + ev->disc.length_data;
    const unsigned keep = all < snap ? all : snap;              // snap is at least 16, so the address always fits
    f.kind = 'B'; f.channel = 0; f.rssi = ev->disc.rssi; f.a = ev->disc.event_type; f.b = ev->disc.addr.type;
    memcpy(f.data, ev->disc.addr.val, 6);
    memcpy(f.data + 6, ev->disc.data, keep - 6);
    f.len = (uint16_t)all; f.kept = (uint16_t)keep;
    f.t_us = esp_timer_get_time();
    push(&f, false);
    return 0;
}
static void ble_on_sync(void)
{
    ble_hs_util_ensure_addr(0);
    if (ble_hs_id_infer_auto(0, &ble_addr_type) == 0) ble_synced = true;
}
static void ble_host_task(void *arg)
{
    (void)arg;
    nimble_port_run();
    nimble_port_freertos_deinit();
}
static esp_err_t ble_listen(void)
{
    if (!ble_inited) {
        esp_err_t e = nimble_port_init();
        if (e != ESP_OK) return e;
        ble_hs_cfg.sync_cb = ble_on_sync;
        nimble_port_freertos_init(ble_host_task);
        ble_inited = true;
    }
    for (int i = 0; i < 200 && !ble_synced; i++) vTaskDelay(pdMS_TO_TICKS(10));
    if (!ble_synced) return ESP_ERR_TIMEOUT;
    // window == interval: the receiver stays on, moving between the three advertising channels
    const struct ble_gap_disc_params dp = { .itvl = 0x00A0, .window = 0x00A0, .filter_policy = 0, .limited = 0, .passive = 1, .filter_duplicates = 0 };
    int rc = ble_gap_disc(ble_addr_type, BLE_HS_FOREVER, &dp, ble_event, NULL);
    return rc == 0 || rc == BLE_HS_EALREADY ? ESP_OK : (esp_err_t)(0x7000 + rc);
}
static void ble_quiet(void) { if (ble_inited && ble_gap_disc_active()) ble_gap_disc_cancel(); }

// ---- 802.15.4: receive everything on one channel ----
#if HAVE_Z154
static bool z_inited;
// Called by the driver from its interrupt for every frame. frame[0] is the length including the 2-byte
// checksum; the driver has already checked the checksum and overwritten it with RSSI and LQI.
void esp_ieee802154_receive_done(uint8_t *frame, esp_ieee802154_frame_info_t *info)
{
    static frame_t f;
    if (mode == MODE_Z154 && frame[0] >= 2) {
        unsigned n = frame[0] - 2u;
        f.kind = 'Z'; f.channel = info->channel; f.rssi = info->rssi; f.a = info->lqi; f.b = 0;
        f.len = frame[0]; f.kept = (uint16_t)(n < snap ? n : snap);
        f.t_us = esp_timer_get_time();
        memcpy(f.data, frame + 1, f.kept);
        push(&f, true);
    }
    esp_ieee802154_receive_handle_done(frame);
}
static esp_err_t z154_listen(unsigned ch)
{
    esp_err_t e;
    if (!z_inited) {
        if ((e = esp_ieee802154_enable()) != ESP_OK) return e;
#if CONFIG_ESP_COEX_SW_COEXIST_ENABLE
        esp_coex_wifi_i154_enable();
#endif
        esp_ieee802154_set_promiscuous(true);                   // every frame, and no acknowledgements sent
        esp_ieee802154_set_rx_when_idle(true);
        z_inited = true;
    }
    if ((e = esp_ieee802154_set_channel((uint8_t)ch)) != ESP_OK) return e;
    return esp_ieee802154_receive();
}
static void z154_quiet(void) { if (z_inited) esp_ieee802154_sleep(); }
#else
static esp_err_t z154_listen(unsigned ch) { (void)ch; return ESP_ERR_NOT_SUPPORTED; }
static void z154_quiet(void) { }
#endif

// ---- commands ----
static const char *mode_name(void) { return mode == MODE_WIFI ? "wifi" : mode == MODE_BLE ? "ble" : mode == MODE_Z154 ? "z154" : "off"; }

static void listen(sniff_mode_t want, unsigned ch, const char *echo)
{
    // stop whatever was listening first: one radio, one job
    sniff_mode_t was = mode;
    mode = MODE_OFF;
    if (was == MODE_WIFI && want != MODE_WIFI) wifi_quiet();
    if (was == MODE_BLE && want != MODE_BLE) ble_quiet();
    if (was == MODE_Z154 && want != MODE_Z154) z154_quiet();
    esp_err_t e = want == MODE_WIFI ? wifi_listen(ch) : want == MODE_BLE ? ble_listen() : want == MODE_Z154 ? z154_listen(ch) : ESP_OK;
    if (e != ESP_OK) { last_err = e; say("ERR %s 0x%x", echo, (unsigned)e); return; }
    channel = want == MODE_BLE || want == MODE_OFF ? 0 : ch;
    last_err = 0;
    seen = dropped = reported = filtered = 0;
    mode = want;
    say("OK %s", echo);
}

static void handle_line(char *line)
{
    char *arg = strchr(line, ' ');
    if (arg) *arg++ = 0; else arg = line + strlen(line);
    const long v = strtol(arg, NULL, 10);
    if (!strcmp(line, "SYNC")) { say("SYNC %s", arg); return; }             // the resync ESP-SDR clients send on connecting: echo it
    if (!strcmp(line, "INFO")) { say("XWSNF %d %s", XW_SNIFF_VERSION, CONFIG_IDF_TARGET); return; }
    if (!strcmp(line, "CAPS")) { say("CAPS WIFI24%s BLE%s SNAP FILTER", HAVE_WIFI5 ? " WIFI5" : "", HAVE_Z154 ? " Z154" : ""); return; }
    if (!strcmp(line, "VERSION?")) { say("VERSION {\"image\":\"sniffer\",\"proto\":%d,\"target\":\"%s\",\"revision\":\"%s\",\"idf\":\"%s\"}", XW_SNIFF_VERSION, CONFIG_IDF_TARGET, XW_BUILD_REV, esp_get_idf_version()); return; }
    if (!strcmp(line, "TIME?")) { say("TIME %" PRId64, esp_timer_get_time()); return; }
    if (!strcmp(line, "STATUS?")) {
        say("STATUS {\"mode\":\"%s\",\"channel\":%u,\"snap\":%u,\"filter\":\"%s\",\"seen\":%" PRIu32 ",\"reported\":%" PRIu32 ",\"dropped\":%" PRIu32 ",\"filtered\":%" PRIu32 ",\"err\":%d,\"z154\":%s,\"wifi5\":%s}",
            mode_name(), channel, snap, only_ours ? "xw" : "all", seen, reported, dropped, filtered, last_err, HAVE_Z154 ? "true" : "false", HAVE_WIFI5 ? "true" : "false");
        return;
    }
    if (!strcmp(line, "OFF")) { listen(MODE_OFF, 0, "OFF"); return; }
    if (!strcmp(line, "BLE")) { listen(MODE_BLE, 0, "BLE"); return; }
    if (!strcmp(line, "WIFI")) {
        const bool ok24 = v >= 1 && v <= 14, ok5 = HAVE_WIFI5 && v >= 36 && v <= 177;
        if (!ok24 && !ok5) { say("ERR WIFI channel"); return; }
        char echo[16]; snprintf(echo, sizeof echo, "WIFI %ld", v);
        listen(MODE_WIFI, (unsigned)v, echo); return;
    }
    if (!strcmp(line, "Z154")) {
        if (!HAVE_Z154) { say("ERR Z154 unsupported"); return; }
        if (v < 11 || v > 26) { say("ERR Z154 channel"); return; }
        char echo[16]; snprintf(echo, sizeof echo, "Z154 %ld", v);
        listen(MODE_Z154, (unsigned)v, echo); return;
    }
    if (!strcmp(line, "SNAP")) {
        if (v < 16 || v > SNAP_MAX) { say("ERR SNAP 16..%d", SNAP_MAX); return; }
        snap = (unsigned)v; say("OK SNAP %u", snap); return;
    }
    if (!strcmp(line, "FILTER")) {
        if (!strcmp(arg, "XW")) only_ours = true; else if (!strcmp(arg, "ALL")) only_ours = false; else { say("ERR FILTER XW|ALL"); return; }
        say("OK FILTER %s", arg); return;
    }
    if (!strcmp(line, "RESET")) { say("OK RESET"); vTaskDelay(pdMS_TO_TICKS(50)); esp_restart(); }
    say("ERR command");
}

static void console_task(void *arg)
{
    (void)arg;
    static char line[96];
    size_t n = 0;
    for (;;) {
        uint8_t ch;
        if (usb_serial_jtag_read_bytes(&ch, 1, pdMS_TO_TICKS(50)) != 1) continue;
        if (ch == '\r') continue;
        if (ch == '\n') { line[n] = 0; if (n) handle_line(line); n = 0; continue; }
        if (n < sizeof line - 1) line[n++] = (char)ch; else n = 0;      // an over-long line is dropped whole
    }
}

void app_main(void)
{
    esp_log_level_set("*", ESP_LOG_NONE);                    // the serial port carries the command protocol, not logs
    usb_serial_jtag_driver_config_t uc = USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT();
    uc.tx_buffer_size = 4096;
    usb_serial_jtag_driver_install(&uc);
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) { nvs_flash_erase(); nvs_flash_init(); }
    out_lock = xSemaphoreCreateMutex();
    frames = xQueueCreate(QUEUE_LEN, sizeof(frame_t));
    say("XWSNF %d %s", XW_SNIFF_VERSION, CONFIG_IDF_TARGET);  // silent until told what to listen to
    xTaskCreate(frame_task, "xw_frames", 4096, NULL, 5, NULL);
    xTaskCreate(console_task, "xw_console", 6144, NULL, 4, NULL);
}
