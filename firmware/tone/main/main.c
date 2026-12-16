// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 LC Linkous
//
// espsdr-web test tone: a steady, unmodulated carrier at a known frequency and
// a known step of attenuation, for measuring a receiver (its gain table, its
// frequency error, its filters). It can also send a continuous run of Wi-Fi or
// BLE test packets at a chosen rate.
//
// Written from scratch for this project. Everything it does to the radio goes
// through Espressif's published RF test functions (esp_phy_cert_test.h, the
// ones ESP-IDF's examples/phy/cert_test uses). Those take over the radio, so
// this image runs no Wi-Fi or Bluetooth stack and is separate from the signal
// source. Nothing here comes from ESP-SDR; see firmware/PROVENANCE.md.
//
// A carrier is a rude thing to leave on. It never starts by itself, it stops
// by itself after HOLD seconds (60 unless changed, 600 at most), and it stops
// at any reset. Serial protocol: handle_line() and firmware/tone/README.md.
#include <inttypes.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/usb_serial_jtag.h"
#include "esp_idf_version.h"
#include "esp_log.h"
#include "esp_phy_cert_test.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "nvs_flash.h"
#include "sdkconfig.h"
#include "soc/soc_caps.h"

#ifndef XW_BUILD_REV
#define XW_BUILD_REV "unknown"
#endif
#define XW_TONE_VERSION 1
#define HOLD_MAX_S 600

typedef enum { OUT_OFF, OUT_TONE_WIFI, OUT_TONE_BLE, OUT_PKT_WIFI, OUT_PKT_BLE } output_t;
static output_t output = OUT_OFF;
static unsigned channel;                  // Wi-Fi channel 1..14 or BLE RF channel 0..39
static unsigned atten_qdb;                // attenuation below full power, in quarter dB
static unsigned hold_s = 60;              // a carrier or packet run stops by itself after this long
static int64_t stop_at_us;                // when the current output stops by itself
static uint32_t starts, auto_stops;
static const char *rate_text = "";

static void say(const char *fmt, ...)
{
    char line[400];
    va_list ap; va_start(ap, fmt);
    int n = vsnprintf(line, sizeof line - 1, fmt, ap);
    va_end(ap);
    if (n < 0) return;
    if (n > (int)sizeof line - 2) n = sizeof line - 2;
    line[n++] = '\n';
    usb_serial_jtag_write_bytes(line, n, pdMS_TO_TICKS(200));
}

// Centre frequency of what is (or was last) being sent.
static unsigned mhz_of(output_t o, unsigned ch)
{
    if (o == OUT_TONE_BLE || o == OUT_PKT_BLE) return 2402 + 2 * ch;
    return ch == 14 ? 2484 : 2407 + 5 * ch;
}

static void output_stop(void)
{
    if (output == OUT_TONE_WIFI) esp_phy_wifi_tx_tone(0, channel, atten_qdb);
    else if (output == OUT_TONE_BLE) esp_phy_bt_tx_tone(0, channel, atten_qdb);
    else if (output == OUT_PKT_WIFI || output == OUT_PKT_BLE) esp_phy_test_start_stop(0);
    output = OUT_OFF;
}
static void started(output_t o, unsigned ch, unsigned atten)
{
    output = o; channel = ch; atten_qdb = atten; starts++;
    stop_at_us = esp_timer_get_time() + (int64_t)hold_s * 1000000;
}

// Wi-Fi rates by the name a person would type.
static const struct { const char *name; esp_phy_wifi_rate_t rate; } RATES[] = {
    { "1", PHY_RATE_1M }, { "2", PHY_RATE_2M }, { "5.5", PHY_RATE_5M5 }, { "11", PHY_RATE_11M },
    { "6", PHY_RATE_6M }, { "9", PHY_RATE_9M }, { "12", PHY_RATE_12M }, { "18", PHY_RATE_18M },
    { "24", PHY_RATE_24M }, { "36", PHY_RATE_36M }, { "48", PHY_RATE_48M }, { "54", PHY_RATE_54M },
    { "MCS0", PHY_RATE_MCS0 }, { "MCS1", PHY_RATE_MCS1 }, { "MCS2", PHY_RATE_MCS2 }, { "MCS3", PHY_RATE_MCS3 },
    { "MCS4", PHY_RATE_MCS4 }, { "MCS5", PHY_RATE_MCS5 }, { "MCS6", PHY_RATE_MCS6 }, { "MCS7", PHY_RATE_MCS7 },
};

// The packet functions do not return while they send, so each run gets its own task (as in ESP-IDF's example).
static struct { unsigned ch, atten, len, gap_us; esp_phy_wifi_rate_t rate; } pkt;
static void wifi_pkt_task(void *arg)
{
    (void)arg;
    esp_phy_test_start_stop(3);
    esp_phy_wifi_tx(pkt.ch, pkt.rate, (int8_t)pkt.atten, pkt.len, pkt.gap_us, 0);
    vTaskDelete(NULL);
}
static void ble_pkt_task(void *arg)
{
    (void)arg;
    esp_phy_test_start_stop(3);
    // power level 8 is about 0 dBm; 37 bytes of PRBS9, the usual test sync word, 1 Mbit/s, until stopped
    esp_phy_ble_tx(8, pkt.ch, 37, PHY_BLE_TYPE_prbs9, 0x71764129, PHY_BLE_RATE_1M, 0);
    vTaskDelete(NULL);
}

// Up to four unsigned numbers after the words of a command; returns how many were read, -1 for a bad one.
static int numbers(char *s, unsigned *out, int max)
{
    int n = 0;
    for (char *tok = strtok(s, " "); tok; tok = strtok(NULL, " ")) {
        char *end; unsigned long v = strtoul(tok, &end, 10);
        if (*end || end == tok || n == max) return -1;
        out[n++] = (unsigned)v;
    }
    return n;
}

static void handle_line(char *line)
{
    char *arg = strchr(line, ' ');
    if (arg) *arg++ = 0; else arg = line + strlen(line);
    if (!strcmp(line, "SYNC")) { say("SYNC %s", arg); return; }             // the resync ESP-SDR clients send on connecting: echo it
    if (!strcmp(line, "INFO")) { say("XWTONE %d %s", XW_TONE_VERSION, CONFIG_IDF_TARGET); return; }
    if (!strcmp(line, "CAPS")) { say("CAPS TONE_WIFI TONE_BLE PKT_WIFI PKT_BLE HOLD"); return; }
    if (!strcmp(line, "VERSION?")) { say("VERSION {\"image\":\"tone\",\"proto\":%d,\"target\":\"%s\",\"revision\":\"%s\",\"idf\":\"%s\"}", XW_TONE_VERSION, CONFIG_IDF_TARGET, XW_BUILD_REV, esp_get_idf_version()); return; }
    if (!strcmp(line, "STATUS?")) {
        static const char *names[] = { "off", "tone-wifi", "tone-ble", "pkt-wifi", "pkt-ble" };
        const int64_t left = output == OUT_OFF ? 0 : (stop_at_us - esp_timer_get_time()) / 1000000;
        say("STATUS {\"output\":\"%s\",\"channel\":%u,\"mhz\":%u,\"atten_qdb\":%u,\"rate\":\"%s\",\"hold_s\":%u,\"left_s\":%d,\"starts\":%" PRIu32 ",\"auto_stops\":%" PRIu32 "}",
            names[output], channel, output == OUT_OFF ? 0 : mhz_of(output, channel), atten_qdb, output == OUT_PKT_WIFI ? rate_text : "", hold_s, (int)(left < 0 ? 0 : left), starts, auto_stops);
        return;
    }
    if (!strcmp(line, "OFF")) { output_stop(); say("OK OFF"); return; }
    if (!strcmp(line, "HOLD")) {
        unsigned v[1];
        if (numbers(arg, v, 1) != 1 || v[0] < 1 || v[0] > HOLD_MAX_S) { say("ERR HOLD 1..%d", HOLD_MAX_S); return; }
        hold_s = v[0];
        if (output != OUT_OFF) stop_at_us = esp_timer_get_time() + (int64_t)hold_s * 1000000;
        say("OK HOLD %u", hold_s); return;
    }
    if (!strcmp(line, "RESET")) { output_stop(); say("OK RESET"); vTaskDelay(pdMS_TO_TICKS(50)); esp_restart(); }

    // TONE WIFI <channel 1..14> [attenuation, quarter dB]      a carrier at the channel's centre: 2412 + 5 (ch - 1) MHz
    // TONE BLE <channel 0..39> [attenuation]                    a carrier at 2402 + 2 ch MHz
    // TONE MHZ <even MHz 2402..2480> [attenuation]              the same, by frequency
    // PKT WIFI <channel> <rate> [attenuation] [bytes] [gap us]  Wi-Fi test packets without pause: rate 1 2 5.5 11 6 .. 54 MCS0 .. MCS7
    // PKT BLE <channel 0..39>                                   BLE test packets (PRBS9, 37 bytes) at about 0 dBm
    const bool tone = !strcmp(line, "TONE"), packets = !strcmp(line, "PKT");
    if (tone || packets) {
        char *rest = strchr(arg, ' ');
        if (rest) *rest++ = 0; else rest = arg + strlen(arg);
        const bool wifi = !strcmp(arg, "WIFI"), ble = !strcmp(arg, "BLE"), by_mhz = tone && !strcmp(arg, "MHZ");
        if (!wifi && !ble && !by_mhz) { say("ERR %s WIFI|BLE%s", line, tone ? "|MHZ" : ""); return; }
        esp_phy_wifi_rate_t rate = PHY_RATE_1M;
        const char *name = "";
        if (packets && wifi) {
            // the channel comes first, then the rate's name, then numbers again
            char *r = strchr(rest, ' ');
            if (!r) { say("ERR PKT WIFI <channel> <rate> [atten] [bytes] [gap_us]"); return; }
            *r++ = 0;
            char *after = strchr(r, ' ');
            if (after) *after++ = 0;
            int found = -1;
            for (unsigned i = 0; i < sizeof RATES / sizeof RATES[0]; i++) if (!strcmp(r, RATES[i].name)) found = (int)i;
            if (found < 0) { say("ERR PKT rate"); return; }
            rate = RATES[found].rate; name = RATES[found].name;
            // put channel and the remaining numbers back into one list
            static char joined[80];
            snprintf(joined, sizeof joined, "%s %s", rest, after ? after : "");
            rest = joined;
        }
        unsigned v[4] = { 0, 0, 0, 0 };
        const int n = numbers(rest, v, packets && wifi ? 4 : packets ? 1 : 2);
        if (n < 1) { say("ERR %s args", line); return; }
        unsigned ch = v[0];
        if (by_mhz) { if (ch < 2402 || ch > 2480 || (ch & 1)) { say("ERR TONE MHZ even 2402..2480"); return; } ch = (ch - 2402) / 2; }
        else if (wifi ? (ch < 1 || ch > 14) : ch > 39) { say("ERR %s channel", line); return; }
        const unsigned atten = n > 1 ? v[1] : 0;
        if (atten > 160) { say("ERR %s attenuation 0..160 (quarter dB)", line); return; }
        output_stop();                                             // one output at a time
        if (tone && wifi) { esp_phy_wifi_tx_tone(1, ch, atten); started(OUT_TONE_WIFI, ch, atten); }
        else if (tone) { esp_phy_bt_tx_tone(1, ch, atten); started(OUT_TONE_BLE, ch, atten); }
        else if (wifi) {
            pkt.ch = ch; pkt.rate = rate; pkt.atten = atten; pkt.len = n > 2 ? v[2] : 100; pkt.gap_us = n > 3 ? v[3] : 1000;
            if (pkt.len < 24 || pkt.len > 1500) { say("ERR PKT bytes 24..1500"); return; }
            rate_text = name;
            xTaskCreate(wifi_pkt_task, "xw_pkt", 10240, NULL, 4, NULL);
            started(OUT_PKT_WIFI, ch, atten);
        } else {
            pkt.ch = ch;
            xTaskCreate(ble_pkt_task, "xw_pkt", 10240, NULL, 4, NULL);
            started(OUT_PKT_BLE, ch, 0);
        }
        say("OK %s %u MHz, stops in %u s", tone ? "TONE" : "PKT", mhz_of(output, channel), hold_s);
        return;
    }
    say("ERR command");
}

// Stops an output that has been on for its hold time.
static void watch_task(void *arg)
{
    (void)arg;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(100));
        if (output != OUT_OFF && esp_timer_get_time() >= stop_at_us) { output_stop(); auto_stops++; }
    }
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
    usb_serial_jtag_driver_install(&uc);
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) { nvs_flash_erase(); nvs_flash_init(); }
    // what the RF test library needs before any of its functions (ESP-IDF's examples/phy/cert_test does the same)
#if SOC_WIFI_SUPPORTED
    esp_wifi_power_domain_on();
#endif
    esp_phy_rftest_config(1);
    esp_phy_rftest_init();
    say("XWTONE %d %s", XW_TONE_VERSION, CONFIG_IDF_TARGET);   // silent on the air until told otherwise
    xTaskCreate(watch_task, "xw_watch", 3072, NULL, 5, NULL);
    xTaskCreate(console_task, "xw_console", 6144, NULL, 4, NULL);
}
