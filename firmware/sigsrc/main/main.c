// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 LC Linkous
//
// espsdr-web signal source: a board that transmits short, known packets on a
// schedule so a receiver has something certain to look for. BLE advertising
// on every chip; 802.15.4 where the chip has that radio (ESP32-C5, C6, H2);
// raw Wi-Fi frames, experimental and off by default.
//
// Written from scratch on ESP-IDF's public APIs. Nothing here comes from
// ESP-SDR; see firmware/PROVENANCE.md.
//
// One task decides what is due and sends it. With "cycle" on, only one signal
// type transmits at a time, in turn; otherwise all enabled types run on their
// own intervals and the radio's coexistence logic arbitrates. The counters in
// STATUS? say what each radio actually accepted.
//
// Serial (USB Serial/JTAG, one command per line): see handle_line() and
// firmware/sigsrc/README.md.
#include <inttypes.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/usb_serial_jtag.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_partition.h"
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

#include "xw_proto.h"

#ifndef XW_BUILD_REV
#define XW_BUILD_REV "unknown"
#endif
#define XW_CFG_PARTITION_TYPE ((esp_partition_type_t)0x40)

typedef struct { volatile uint32_t sent, failed; uint32_t seq; int64_t due_ms; bool ready; int last_err; } radio_t;

static xw_config_t cfg;
static bool running;                 // transmitting (START / STOP, and autostart at boot)
static radio_t ble, z154, wifi;
static const char *now_kind = "none";

// ---- serial ----
static void say(const char *fmt, ...)
{
    static char line[1024];                                  // only the console task and app_main (before it starts) call this
    va_list ap; va_start(ap, fmt);
    int n = vsnprintf(line, sizeof line - 1, fmt, ap);
    va_end(ap);
    if (n < 0) return;
    if (n > (int)sizeof line - 2) n = sizeof line - 2;
    line[n++] = '\n';
    usb_serial_jtag_write_bytes(line, n, pdMS_TO_TICKS(100));
}

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }

// ---- settings in flash ----
static bool cfg_load(void)
{
    const esp_partition_t *p = esp_partition_find_first(XW_CFG_PARTITION_TYPE, ESP_PARTITION_SUBTYPE_ANY, "xwcfg");
    uint8_t raw[XW_CFG_LEN];
    if (p && esp_partition_read(p, 0, raw, sizeof raw) == ESP_OK && xw_config_read(&cfg, raw)) return true;
    xw_config_defaults(&cfg);
    return false;
}

static esp_err_t cfg_save(void)
{
    const esp_partition_t *p = esp_partition_find_first(XW_CFG_PARTITION_TYPE, ESP_PARTITION_SUBTYPE_ANY, "xwcfg");
    if (!p) return ESP_ERR_NOT_FOUND;
    uint8_t raw[XW_CFG_LEN];
    xw_config_write(raw, &cfg);
    esp_err_t e = esp_partition_erase_range(p, 0, p->size);
    return e == ESP_OK ? esp_partition_write(p, 0, raw, sizeof raw) : e;
}

// ---- BLE: a non-connectable advertisement whose data is rewritten each interval ----
static uint8_t ble_addr_type;
static bool ble_synced, ble_advertising;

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

static void ble_init(void)
{
    if (ble.ready) return;
    esp_err_t e = nimble_port_init();
    if (e != ESP_OK) { ble.last_err = e; return; }
    ble_hs_cfg.sync_cb = ble_on_sync;
    nimble_port_freertos_init(ble_host_task);
    ble.ready = true;
}

static void ble_stop(void)
{
    if (ble_advertising) { ble_gap_adv_stop(); ble_advertising = false; }
}

static void ble_send(void)
{
    if (!ble.ready || !ble_synced) return;
    uint8_t adv[XW_BLE_ADV_LEN];
    const xw_record_t r = { .kind = XW_KIND_BLE, .id = cfg.id, .seq = ble.seq, .power_dbm = XW_POWER_UNSET, .channel = 0 };
    size_t n = xw_ble_adv_data(adv, &r);
    int rc = ble_gap_adv_set_data(adv, (int)n);
    if (rc == 0 && !ble_advertising) {
        struct ble_gap_adv_params p = { 0 };
        p.conn_mode = BLE_GAP_CONN_MODE_NON;
        p.disc_mode = BLE_GAP_DISC_MODE_NON;
        p.itvl_min = p.itvl_max = (uint16_t)(cfg.ble_interval_ms * 1000u / 625u);   // units of 0.625 ms
        rc = ble_gap_adv_start(ble_addr_type, NULL, BLE_HS_FOREVER, &p, NULL, NULL);
        if (rc == 0) ble_advertising = true;
    }
    if (rc == 0) { ble.sent++; ble.seq++; } else { ble.failed++; ble.last_err = rc; }
}

// ---- 802.15.4 ----
#if HAVE_Z154
static uint8_t z_frame[XW_Z154_BUF_LEN];
static volatile bool z_busy;
static int z_index;

// Called by the driver from interrupt context: count and return.
void esp_ieee802154_transmit_done(const uint8_t *frame, const uint8_t *ack, esp_ieee802154_frame_info_t *ack_frame_info)
{
    (void)frame; (void)ack; (void)ack_frame_info;
    z154.sent++; z_busy = false;
}

void esp_ieee802154_transmit_failed(const uint8_t *frame, esp_ieee802154_tx_error_t error)
{
    (void)frame;
    z154.failed++; z154.last_err = (int)error; z_busy = false;
}

static void z154_init(void)
{
    if (z154.ready) return;
    esp_err_t e = esp_ieee802154_enable();
    if (e != ESP_OK) { z154.last_err = e; return; }
#if CONFIG_ESP_COEX_SW_COEXIST_ENABLE
    esp_coex_wifi_i154_enable();
#endif
    esp_ieee802154_set_promiscuous(true);
    esp_ieee802154_set_panid(XW_Z154_PAN);
    esp_ieee802154_set_txpower(cfg.power_dbm);
    z154.ready = true;
}

static void z154_send(void)
{
    if (!z154.ready || !cfg.z154_channels) return;
    if (z_busy) { z154.failed++; z154.last_err = -1; z_busy = false; return; }   // the last frame never reported back
    int ch = -1;
    for (int k = 0; k < 16 && ch < 0; k++) { z_index = (z_index + 1) % 16; if (cfg.z154_channels & (1u << z_index)) ch = 11 + z_index; }
    if (ch < 0) return;
    const xw_record_t r = { .kind = XW_KIND_Z154, .id = cfg.id, .seq = z154.seq++, .power_dbm = cfg.power_dbm, .channel = (uint8_t)ch };
    xw_z154_frame(z_frame, &r);
    esp_ieee802154_set_channel((uint8_t)ch);
    z_busy = true;
    esp_err_t e = esp_ieee802154_transmit(z_frame, false);
    if (e != ESP_OK) { z_busy = false; z154.failed++; z154.last_err = e; }
}
#else
static void z154_init(void) { }
static void z154_send(void) { }
#endif

// ---- Wi-Fi: raw frames at one fixed rate per "epoch" ----
// The transmit rate can only be set between esp_wifi_init() and
// esp_wifi_start(), and 1 Mbit/s exists only at 2.4 GHz, so the work is cut
// into epochs of (band, rate). Changing epoch stops and restarts Wi-Fi.
typedef struct { bool five; uint8_t rate; } epoch_t;
static epoch_t epochs[8];
static int n_epochs, epoch_i = -1, wifi_ch_i;
static bool wifi_inited, wifi_started;
static int64_t epoch_until_ms;

static bool have_wifi5(void)
{
    if (!HAVE_WIFI5) return false;
    for (int i = 0; i < 4; i++) if (cfg.wifi5_channels[i]) return true;
    return false;
}

static void wifi_plan(void)
{
    static const uint8_t all[] = { XW_WIFI_RATE_1M, XW_WIFI_RATE_6M, XW_WIFI_RATE_24M, XW_WIFI_RATE_54M };
    n_epochs = 0;
    for (size_t k = 0; k < sizeof all; k++) {
        if (cfg.wifi_rate != XW_WIFI_RATE_CYCLE && cfg.wifi_rate != all[k]) continue;
        if (cfg.wifi24_channels) epochs[n_epochs++] = (epoch_t){ false, all[k] };
        if (have_wifi5() && all[k] != XW_WIFI_RATE_1M) epochs[n_epochs++] = (epoch_t){ true, all[k] };
    }
    epoch_i = -1; epoch_until_ms = 0;
}

static void wifi_stop(void)
{
    if (wifi_started) { esp_wifi_stop(); wifi_started = false; }
}

static bool wifi_enter_epoch(int i)
{
    static const wifi_phy_rate_t rates[] = { WIFI_PHY_RATE_1M_L, WIFI_PHY_RATE_6M, WIFI_PHY_RATE_24M, WIFI_PHY_RATE_54M };
    const epoch_t ep = epochs[i];
    wifi_stop();
    if (!wifi_inited) {
        esp_netif_init();
        esp_event_loop_create_default();
        wifi_init_config_t wc = WIFI_INIT_CONFIG_DEFAULT();
        esp_err_t e = esp_wifi_init(&wc);
        if (e != ESP_OK) { wifi.last_err = e; return false; }
        esp_wifi_set_storage(WIFI_STORAGE_RAM);
        esp_wifi_set_mode(WIFI_MODE_STA);
        wifi_inited = true;
    }
    const char cc[3] = { cfg.country[0], cfg.country[1], 0 };
    esp_wifi_set_country_code(cc, false);
    wifi_tx_rate_config_t rc = { 0 };
    rc.phymode = ep.rate == XW_WIFI_RATE_1M ? WIFI_PHY_MODE_11B : ep.five ? WIFI_PHY_MODE_11A : WIFI_PHY_MODE_11G;
    rc.rate = rates[ep.rate];
    esp_err_t e = esp_wifi_config_80211_tx(WIFI_IF_STA, &rc);
    if (e != ESP_OK) wifi.last_err = e;                       // carry on at the default rate; STATUS? shows the error
    e = esp_wifi_start();
    if (e != ESP_OK) { wifi.last_err = e; return false; }
    wifi_started = true;
    esp_wifi_set_promiscuous(true);                           // lets the channel be set without being connected
    int q = cfg.power_dbm * 4; if (q < 8) q = 8; if (q > 84) q = 84;
    esp_wifi_set_max_tx_power((int8_t)q);                     // quarter-dBm units, 2 to 20 dBm
    epoch_i = i; wifi.ready = true;
    return true;
}

static int wifi_next_channel(bool five)
{
    if (five) {
        for (int k = 0; k < 4; k++) { wifi_ch_i = (wifi_ch_i + 1) % 4; if (cfg.wifi5_channels[wifi_ch_i]) return cfg.wifi5_channels[wifi_ch_i]; }
        return -1;
    }
    for (int k = 0; k < 13; k++) { wifi_ch_i = (wifi_ch_i + 1) % 13; if (cfg.wifi24_channels & (1u << wifi_ch_i)) return 1 + wifi_ch_i; }
    return -1;
}

static void wifi_send(void)
{
    if (!n_epochs) return;
    const int64_t t = now_ms();
    if (epoch_i < 0 || (n_epochs > 1 && t >= epoch_until_ms) || !wifi_started) {
        if (!wifi_enter_epoch((epoch_i + 1) % n_epochs)) { wifi.failed++; return; }
        epoch_until_ms = t + cfg.dwell_ds * 100;
    }
    const epoch_t ep = epochs[epoch_i];
    int ch = wifi_next_channel(ep.five);
    if (ch < 0) return;
    esp_err_t e = esp_wifi_set_channel((uint8_t)ch, WIFI_SECOND_CHAN_NONE);
    if (e == ESP_OK) {
        uint8_t f[XW_WIFI_FRAME_LEN];
        const xw_record_t r = { .kind = XW_KIND_WIFI, .id = cfg.id, .seq = wifi.seq++, .power_dbm = cfg.power_dbm, .channel = (uint8_t)ch };
        e = esp_wifi_80211_tx(WIFI_IF_STA, f, (int)xw_wifi_frame(f, &r), false);
    }
    if (e == ESP_OK) wifi.sent++; else { wifi.failed++; wifi.last_err = e; }
}

// ---- the schedule ----
static void apply_config(void)
{
    xw_config_clamp(&cfg);
    if (cfg.flags & XW_FLAG_BLE) ble_init();
    if (cfg.flags & XW_FLAG_Z154) z154_init();
#if HAVE_Z154
    if (z154.ready) esp_ieee802154_set_txpower(cfg.power_dbm);
#endif
    ble_stop();                                              // restarted with the new interval when next due
    wifi_stop(); wifi_plan();
}

static void tx_task(void *arg)
{
    (void)arg;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(5));
        const int64_t t = now_ms();
        const bool want_ble = running && (cfg.flags & XW_FLAG_BLE);
        const bool want_z = running && (cfg.flags & XW_FLAG_Z154) && HAVE_Z154;
        const bool want_wifi = running && (cfg.flags & XW_FLAG_WIFI);
        bool on_ble = want_ble, on_z = want_z, on_wifi = want_wifi;
        if (cfg.flags & XW_FLAG_CYCLE) {                       // one at a time, each for one dwell
            const int n = want_ble + want_z + want_wifi;
            const int slot = n ? (int)((t / (cfg.dwell_ds * 100)) % n) : -1;
            int k = 0;
            on_ble = want_ble && slot == k; if (want_ble) k++;
            on_z = want_z && slot == k; if (want_z) k++;
            on_wifi = want_wifi && slot == k;
        }
        now_kind = !running ? "none" : (cfg.flags & XW_FLAG_CYCLE) ? (on_ble ? "ble" : on_z ? "z154" : on_wifi ? "wifi" : "none") : "all";
        if (!on_ble) ble_stop();
        if (!on_wifi) wifi_stop();
        if (on_ble && t >= ble.due_ms) { ble.due_ms = t + cfg.ble_interval_ms; ble_send(); }
        if (on_z && t >= z154.due_ms) { z154.due_ms = t + cfg.z154_interval_ms; z154_send(); }
        if (on_wifi && t >= wifi.due_ms) { wifi.due_ms = t + cfg.wifi_interval_ms; wifi_send(); }
    }
}

// ---- commands ----
static void list_bits(char *out, size_t n, uint16_t bits, int first)
{
    size_t o = 0; out[0] = 0;
    for (int k = 0; k < 16; k++) if (bits & (1u << k)) o += (size_t)snprintf(out + o, o < n ? n - o : 0, "%s%d", o ? "," : "", first + k);
}

static uint16_t parse_bits(const char *s, int first, int last)
{
    uint16_t bits = 0;
    while (*s) {
        char *end; long v = strtol(s, &end, 10);
        if (end == s) break;
        if (v >= first && v <= last) bits |= (uint16_t)(1u << (v - first));
        s = *end == ',' ? end + 1 : end;
    }
    return bits;
}

static const char *rate_name(uint8_t r)
{
    return r == XW_WIFI_RATE_1M ? "1" : r == XW_WIFI_RATE_6M ? "6" : r == XW_WIFI_RATE_24M ? "24" : r == XW_WIFI_RATE_54M ? "54" : "CYCLE";
}

static void status(void)
{
    char z[64], w[64];
    list_bits(z, sizeof z, cfg.z154_channels, 11); list_bits(w, sizeof w, cfg.wifi24_channels, 1);
    say("STATUS {\"running\":%s,\"autostart\":%s,\"cycle\":%s,\"dwell_ms\":%d,\"now\":\"%s\",\"id\":%u,\"power\":%d,\"country\":\"%c%c\",\"uptime_ms\":%" PRId64 ","
        "\"ble\":{\"on\":%s,\"ready\":%s,\"interval\":%u,\"sent\":%" PRIu32 ",\"failed\":%" PRIu32 ",\"err\":%d},"
        "\"z154\":{\"supported\":%s,\"on\":%s,\"ready\":%s,\"interval\":%u,\"channels\":[%s],\"sent\":%" PRIu32 ",\"failed\":%" PRIu32 ",\"err\":%d},"
        "\"wifi\":{\"on\":%s,\"ready\":%s,\"interval\":%u,\"rate\":\"%s\",\"channels\":[%s],\"channels5\":[%u,%u,%u,%u],\"five\":%s,\"sent\":%" PRIu32 ",\"failed\":%" PRIu32 ",\"err\":%d}}",
        running ? "true" : "false", (cfg.flags & XW_FLAG_AUTOSTART) ? "true" : "false", (cfg.flags & XW_FLAG_CYCLE) ? "true" : "false", cfg.dwell_ds * 100, now_kind,
        cfg.id, cfg.power_dbm, cfg.country[0], cfg.country[1], now_ms(),
        (cfg.flags & XW_FLAG_BLE) ? "true" : "false", ble.ready && ble_synced ? "true" : "false", cfg.ble_interval_ms, ble.sent, ble.failed, ble.last_err,
        HAVE_Z154 ? "true" : "false", (cfg.flags & XW_FLAG_Z154) ? "true" : "false", z154.ready ? "true" : "false", cfg.z154_interval_ms, z, z154.sent, z154.failed, z154.last_err,
        (cfg.flags & XW_FLAG_WIFI) ? "true" : "false", wifi.ready ? "true" : "false", cfg.wifi_interval_ms, rate_name(cfg.wifi_rate), w,
        cfg.wifi5_channels[0], cfg.wifi5_channels[1], cfg.wifi5_channels[2], cfg.wifi5_channels[3], HAVE_WIFI5 ? "true" : "false", wifi.sent, wifi.failed, wifi.last_err);
}

// "ON", "OFF", then an optional number. Returns false if the first word is neither.
static bool on_off(const char *arg, uint8_t flag, uint16_t *interval)
{
    if (strncmp(arg, "ON", 2) == 0) { cfg.flags |= flag; arg += 2; }
    else if (strncmp(arg, "OFF", 3) == 0) { cfg.flags &= (uint8_t)~flag; arg += 3; }
    else return false;
    if (interval && *arg == ' ') { long v = strtol(arg + 1, NULL, 10); if (v > 0 && v < 65536) *interval = (uint16_t)v; }
    return true;
}

static void handle_line(char *line)
{
    char *arg = strchr(line, ' ');
    if (arg) *arg++ = 0; else arg = line + strlen(line);
    bool changed = true;
    if (!strcmp(line, "SYNC")) { say("SYNC %s", arg); return; }                 // the resync ESP-SDR clients send on connecting: echo it
    if (!strcmp(line, "INFO")) { say("XWSRC %d %s %u", XW_PROTO_VERSION, CONFIG_IDF_TARGET, cfg.id); return; }
    if (!strcmp(line, "CAPS")) { say("CAPS BLE%s WIFI%s CYCLE SAVE", HAVE_Z154 ? " Z154" : "", HAVE_WIFI5 ? " WIFI5" : ""); return; }
    if (!strcmp(line, "VERSION?")) { say("VERSION {\"image\":\"sigsrc\",\"revision\":\"%s\",\"profile\":\"%s\",\"proto\":%d}", XW_BUILD_REV, CONFIG_IDF_TARGET, XW_PROTO_VERSION); return; }
    if (!strcmp(line, "STATUS?")) { status(); return; }
    if (!strcmp(line, "START")) { running = true; say("OK START"); return; }
    if (!strcmp(line, "STOP")) { running = false; say("OK STOP"); return; }
    if (!strcmp(line, "SAVE")) { esp_err_t e = cfg_save(); if (e == ESP_OK) say("OK SAVE"); else say("ERR save %d", (int)e); return; }
    if (!strcmp(line, "RESET")) { say("OK RESET"); vTaskDelay(pdMS_TO_TICKS(50)); esp_restart(); }
    if (!strcmp(line, "DEFAULTS")) xw_config_defaults(&cfg);
    else if (!strcmp(line, "BLE")) changed = on_off(arg, XW_FLAG_BLE, &cfg.ble_interval_ms);
    else if (!strcmp(line, "Z154")) changed = on_off(arg, XW_FLAG_Z154, &cfg.z154_interval_ms);
    else if (!strcmp(line, "WIFI")) changed = on_off(arg, XW_FLAG_WIFI, &cfg.wifi_interval_ms);
    else if (!strcmp(line, "AUTOSTART")) changed = on_off(arg, XW_FLAG_AUTOSTART, NULL);
    else if (!strcmp(line, "CYCLE")) { uint16_t d = cfg.dwell_ds; changed = on_off(arg, XW_FLAG_CYCLE, &d); cfg.dwell_ds = d > 250 ? 250 : (uint8_t)d; }
    else if (!strcmp(line, "Z154CH")) cfg.z154_channels = parse_bits(arg, 11, 26);
    else if (!strcmp(line, "WIFICH")) cfg.wifi24_channels = parse_bits(arg, 1, 13);
    else if (!strcmp(line, "WIFI5CH")) { memset(cfg.wifi5_channels, 0, 4); for (int i = 0; i < 4 && *arg; i++) { char *end; cfg.wifi5_channels[i] = (uint8_t)strtol(arg, &end, 10); arg = *end == ',' ? end + 1 : end; } }
    else if (!strcmp(line, "WIFIRATE")) cfg.wifi_rate = !strcmp(arg, "CYCLE") ? XW_WIFI_RATE_CYCLE : !strcmp(arg, "6") ? XW_WIFI_RATE_6M : !strcmp(arg, "24") ? XW_WIFI_RATE_24M : !strcmp(arg, "54") ? XW_WIFI_RATE_54M : XW_WIFI_RATE_1M;
    else if (!strcmp(line, "POWER")) cfg.power_dbm = (int8_t)strtol(arg, NULL, 10);
    else if (!strcmp(line, "ID")) cfg.id = (uint16_t)strtol(arg, NULL, 10);
    else if (!strcmp(line, "COUNTRY") && strlen(arg) >= 2) { cfg.country[0] = arg[0]; cfg.country[1] = arg[1]; }
    else { say("ERR unknown %s", line); return; }
    if (!changed) { say("ERR args %s", line); return; }
    apply_config();
    say("OK %s", line);
}

static void console_task(void *arg)
{
    (void)arg;
    static char line[160];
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
    usb_serial_jtag_driver_install(&uc);
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) { nvs_flash_erase(); nvs_flash_init(); }

    const bool stored = cfg_load();
    running = (cfg.flags & XW_FLAG_AUTOSTART) != 0;
    apply_config();
    say("XWSRC %d %s %u %s", XW_PROTO_VERSION, CONFIG_IDF_TARGET, cfg.id, stored ? "settings=stored" : "settings=defaults");
    xTaskCreate(tx_task, "xw_tx", 6144, NULL, 5, NULL);
    xTaskCreate(console_task, "xw_console", 6144, NULL, 4, NULL);
}
