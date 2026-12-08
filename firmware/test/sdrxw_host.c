// SPDX-License-Identifier: GPL-3.0-or-later
// PC test of firmware/sdr-xw/patches: ESP-SDR's shared capture and command
// code (burst_capture.h, burst_commands.h), with the patch applied, compiled
// here with a made-up receiver around it. It includes ESP-SDR headers, so it
// carries ESP-SDR's licence, and it can only be built where upstream is
// checked out and patched: the sdrxw job of .github/workflows/firmware.yml, or
//
//   git -C <esp-sdr at the pin> apply <this repo>/firmware/sdr-xw/patches/*.patch
//   cc -std=gnu17 -Wall -Wextra -Werror -I firmware/test/fake_sdr -I <esp-sdr>/main/common firmware/test/sdrxw_host.c -o /tmp/sdrxw_host && /tmp/sdrxw_host
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int checks;
#define CHECK(c) do { checks++; if (!(c)) { fprintf(stderr, "FAILED %s:%d: %s\n", __FILE__, __LINE__, #c); exit(1); } } while (0)

// ---- the receiver the shared code expects around it ----
static uint32_t words[16384];
#define IQ_BUFFER words
#define IQ_WORDS 16380u
static char out[70000]; static size_t out_len;
static bool send_bytes(const void *d, size_t n) { memcpy(out + out_len, d, n); out_len += n; out[out_len] = 0; return true; }
static void reply(const char *s) { send_bytes(s, strlen(s)); }
static int64_t now_us = 123456789012LL;
int64_t esp_timer_get_time(void) { return now_us; }
uint32_t esp_rom_crc32_le(uint32_t crc, const uint8_t *p, uint32_t n) { crc = ~crc; while (n--) { crc ^= *p++; for (int k = 0; k < 8; k++) crc = (crc >> 1) ^ (0xedb88320u & -(crc & 1)); } return ~crc; }
typedef enum { BURST_SERIAL_USB, BURST_SERIAL_UART } burst_serial_port_t;
static burst_serial_port_t burst_serial_port(void) { return BURST_SERIAL_USB; }
static unsigned burst_serial_baud(void) { return 0; }
static void vTaskDelay(int t) { (void)t; }
static unsigned frequency_mhz = 2442; static bool rx_ready;
static bool frequency_valid(unsigned mhz) { return mhz >= 2400 && mhz <= 2500; }
static void prepare_rx(void) { rx_ready = true; }
#include "burst_capture.h"
// A capture whose samples carry a known gain index in bits 20..27: 43, dipping to 41 for a while, then 44.
static void fill(unsigned n) { for (unsigned j = 0; j < n; j++) { unsigned g = j < 100 ? 43 : j < 300 ? 41 : 44; words[j] = (g << 20) | ((j & 1023) << 10) | ((1023 - j) & 1023) | 0x30000000u; } }
static bool capture(unsigned n, unsigned rate, unsigned format) { (void)rate; fill(n); now_us += 50000; return burst_send_capture(n, format, 205); }
#define BURST_ID "C5SDR"
#define BURST_MAX_RATE 6
#include "burst_commands.h"

// Send a command; returns the first line of the reply and the number of payload bytes after it.
static const char *cmd(const char *text, size_t *payload)
{
    static char line[128], first[200];
    out_len = 0; out[0] = 0;
    snprintf(line, sizeof line, "%s", text);
    CHECK(burst_common_command(line));
    const char *nl = memchr(out, '\n', out_len); CHECK(nl);
    size_t n = (size_t)(nl - out); memcpy(first, out, n); first[n] = 0;
    if (payload) *payload = out_len - n - 1;
    printf("> %s\n< %s\n", text, first);
    return first;
}

int main(void)
{
    size_t bytes; unsigned long long t; unsigned n, us, g0, lo, hi, changes; char crc[16], tail[8];

    // ---- off after power-up: exactly the stock header ----
    CHECK(!strcmp(cmd("XW_META?", NULL), "XW_META 0 1"));
    const char *h = cmd("CAP16 16380 0", &bytes);
    CHECK(sscanf(h, "DATA %u %8s %u%7s", &n, crc, &us, tail) == 3 && n == 16380 && us == 205);
    CHECK(bytes == 16380 * 2);
    static char stock_payload[40000]; memcpy(stock_payload, strchr(out, '\n') + 1, bytes);
    char stock_crc[16]; strcpy(stock_crc, crc);

    // ---- on: the header gains the board time and the gain indices; the samples and their CRC do not change ----
    CHECK(!strcmp(cmd("XW_META ON", NULL), "OK")); CHECK(!strcmp(cmd("XW_META?", NULL), "XW_META 1 1"));
    h = cmd("CAP16 16380 0", &bytes);
    CHECK(sscanf(h, "DATA %u %8s %u XW1 %llu %u %u %u %u%7s", &n, crc, &us, &t, &g0, &lo, &hi, &changes, tail) == 8);
    CHECK(n == 16380 && us == 205 && t == (unsigned long long)now_us && g0 == 43 && lo == 41 && hi == 44 && changes == 2);
    CHECK(bytes == 16380 * 2 && !strcmp(crc, stock_crc) && !memcmp(strchr(out, '\n') + 1, stock_payload, bytes));
    CHECK(strlen(h) < 120);
    // the 10-bit format and the raw format too
    h = cmd("CAP20 16380 0", &bytes); CHECK(strstr(h, " XW1 ") && bytes == (16380u * 20 + 7) / 8);
    h = cmd("CAP 1024 0", &bytes); CHECK(strstr(h, " 43 41 44 2") && bytes == 1024 * 4);
    h = cmd("CAP16 256 0", &bytes); CHECK(strstr(h, " 43 41 43 1"));          // a short capture ends inside the dip: first 43, lowest 41, highest 43, one change
    // a run of captures: every one carries its own time
    out_len = 0; { char run[] = "RXRUN 512 0 3 16"; CHECK(burst_common_command(run)); }
    {   // the reply is three headers with binary samples between them: search by length, not as text
        int seen = 0; unsigned long long last = 0;
        for (size_t i = 0; i + 5 < out_len; i++) if (!memcmp(out + i, " XW1 ", 5)) { unsigned long long v = strtoull(out + i + 5, NULL, 10); CHECK(v > last); last = v; seen++; }
        CHECK(seen == 3 && out_len > 3 * 1024 && !memcmp(out + out_len - 4, "END\n", 4));
    }
    CHECK(!strncmp(cmd("XW_TIME?", NULL), "XW_TIME ", 8));

    // ---- INFO returns to the stock protocol; OFF does too ----
    CHECK(!strcmp(cmd("INFO", NULL), "C5SDR 6 burst 16380"));
    CHECK(!strcmp(cmd("XW_META?", NULL), "XW_META 0 1"));
    h = cmd("CAP16 16380 0", &bytes); CHECK(!strstr(h, "XW") && sscanf(h, "DATA %u %8s %u%7s", &n, crc, &us, tail) == 3);
    cmd("XW_META ON", NULL); CHECK(!strcmp(cmd("XW_META OFF", NULL), "OK"));
    h = cmd("CAP16 16380 0", &bytes); CHECK(!strstr(h, "XW"));
    // near-misses are not the command
    { char a[] = "XW_META ONX", b[] = "XW_META", c[] = "XW_META  ON"; CHECK(!burst_common_command(a)); CHECK(!burst_common_command(b)); CHECK(!burst_common_command(c)); }
    // the commands it sits beside still work
    CHECK(!strncmp(cmd("SYNC 1796512345678", NULL), "SYNC 1796512345678", 18)); CHECK(!strcmp(cmd("FREQ 2450", NULL), "OK"));

    printf("sdr-xw host test ok: %d checks\n", checks);
    return 0;
}
