// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 LC Linkous
//
// PC test of xw_proto.c, and the writer of the vectors the JavaScript side is
// checked against:
//   cc -std=c11 -Wall -Wextra -Werror -I firmware/sigsrc/main firmware/sigsrc/test/host_test.c firmware/sigsrc/main/xw_proto.c -o /tmp/xw_host_test
//   /tmp/xw_host_test            checks, exit 0 if all pass
//   /tmp/xw_host_test --vectors  prints fixtures/xwsrc_vectors.json
#include "xw_proto.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int fails;
#define CHECK(c) do { if (!(c)) { fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #c); fails++; } } while (0)
static void hex(const char *name, const uint8_t *b, size_t n, const char *end)
{
    printf("  \"%s\": \"", name);
    for (size_t i = 0; i < n; i++) printf("%02x", b[i]);
    printf("\"%s\n", end);
}

int main(int argc, char **argv)
{
    const xw_record_t rec = { .kind = XW_KIND_BLE, .id = 0x1234, .seq = 0x89ABCDEFu, .power_dbm = -4, .channel = 37 };
    uint8_t r[XW_RECORD_LEN], c6[XW_COMPACT_LEN], adv[XW_BLE_ADV_LEN], z[XW_Z154_BUF_LEN], w[XW_WIFI_FRAME_LEN], cfgb[XW_CFG_LEN], defb[XW_CFG_LEN];
    xw_record_write(r, &rec); xw_compact_write(c6, &rec);
    xw_record_t zr = rec; zr.kind = XW_KIND_Z154; zr.channel = 15;
    xw_record_t wr = rec; wr.kind = XW_KIND_WIFI; wr.channel = 6;
    size_t advn = xw_ble_adv_data(adv, &rec), zn = xw_z154_frame(z, &zr), wn = xw_wifi_frame(w, &wr);

    xw_config_t cfg, back, def;
    xw_config_defaults(&def); xw_config_write(defb, &def);
    cfg = def; cfg.flags = XW_FLAG_BLE | XW_FLAG_WIFI | XW_FLAG_CYCLE; cfg.power_dbm = -12; cfg.id = 0xBEEF; cfg.ble_interval_ms = 250;
    cfg.wifi_rate = XW_WIFI_RATE_CYCLE; cfg.wifi5_channels[0] = 36; cfg.wifi5_channels[1] = 149; cfg.country[0] = 'U'; cfg.country[1] = 'S';
    xw_config_write(cfgb, &cfg);

    if (argc > 1 && strcmp(argv[1], "--vectors") == 0) {
        printf("{\n  \"about\": \"Written by firmware/sigsrc/test/host_test.c from the firmware's own xw_proto.c. tests/xwsource_test.mjs checks the page's implementation against these bytes. Regenerate with the command at the top of host_test.c; do not edit by hand.\",\n");
        printf("  \"record\": { \"kind\": %d, \"id\": %d, \"seq\": %u, \"power\": %d, \"channel\": %d },\n", rec.kind, rec.id, (unsigned)rec.seq, rec.power_dbm, rec.channel);
        hex("record_full", r, sizeof r, ","); hex("record_compact", c6, sizeof c6, ",");
        hex("ble_adv_data", adv, advn, ","); hex("z154_tx_buffer", z, zn, ","); hex("wifi_frame", w, wn, ",");
        hex("config_default", defb, sizeof defb, ","); hex("config_custom", cfgb, sizeof cfgb, ",");
        printf("  \"config_custom_fields\": { \"flags\": %d, \"power\": %d, \"id\": %d, \"bleIntervalMs\": %d, \"wifiRate\": %d, \"wifi5\": [36, 149, 0, 0], \"country\": \"US\" },\n", cfg.flags, cfg.power_dbm, cfg.id, cfg.ble_interval_ms, cfg.wifi_rate);
        printf("  \"crc32_of_123456789\": \"%08x\"\n}\n", (unsigned)xw_crc32((const uint8_t *)"123456789", 9));
        return 0;
    }

    CHECK(xw_crc32((const uint8_t *)"123456789", 9) == 0xCBF43926u);          // the standard CRC-32 check value
    CHECK(r[0] == 'X' && r[1] == 'W' && r[2] == 1 && r[3] == XW_KIND_BLE && r[4] == 0x34 && r[5] == 0x12);
    CHECK(r[6] == 0xEF && r[9] == 0x89 && (int8_t)r[10] == -4 && r[11] == 37);
    CHECK(c6[0] == 'X' && c6[1] == 0x34 && c6[2] == 0xEF && c6[3] == 0xCD);
    CHECK(advn == 19 && adv[0] == 2 && adv[1] == 1 && adv[3] == 15 && adv[4] == 0xFF && adv[5] == 0xFF && adv[6] == 0xFF && memcmp(adv + 7, r, 12) == 0);
    CHECK(zn == 14 && z[0] == 15 && z[1] == 0x01 && z[2] == 0x08 && z[4] == 0x58 && z[5] == 0x57 && z[6] == 0xFF && z[8] == 'X' && z[13] == 15);
    CHECK((size_t)z[0] == zn - 1 + 2);                                        // PSDU = everything after the length byte, plus the FCS
    CHECK(wn == 36 && w[0] == 0x08 && w[4] == 0xFF && w[10] == 0x02 && w[11] == 0x58 && w[12] == 0x57 && w[13] == 0x12 && w[14] == 0x34 && w[27] == XW_KIND_WIFI);
    CHECK((uint32_t)((w[22] | (w[23] << 8)) >> 4) == (rec.seq & 0x0FFF));
    CHECK(xw_config_read(&back, cfgb) && back.flags == cfg.flags && back.power_dbm == -12 && back.id == 0xBEEF && back.wifi5_channels[1] == 149 && back.country[0] == 'U');
    cfgb[9] ^= 1; CHECK(!xw_config_read(&back, cfgb)); cfgb[9] ^= 1;          // one flipped bit: rejected
    uint8_t erased[XW_CFG_LEN]; memset(erased, 0xFF, sizeof erased); CHECK(!xw_config_read(&back, erased));
    CHECK(xw_config_read(&back, defb) && (back.flags & XW_FLAG_AUTOSTART) && (back.flags & XW_FLAG_BLE) && !(back.flags & XW_FLAG_WIFI));
    // clamping: nothing out of range survives, and DFS channels are dropped
    xw_config_t wild = def; wild.power_dbm = 60; wild.ble_interval_ms = 1; wild.wifi5_channels[0] = 100; wild.wifi5_channels[1] = 44; wild.country[0] = '?'; wild.wifi_rate = 9; wild.flags = 0xFF;
    xw_config_clamp(&wild);
    CHECK(wild.power_dbm == 20 && wild.ble_interval_ms == 20 && wild.wifi5_channels[0] == 0 && wild.wifi5_channels[1] == 44 && wild.country[0] == '0' && wild.wifi_rate == XW_WIFI_RATE_1M && wild.flags == 0x1F);
    CHECK(!xw_wifi5_allowed(52) && !xw_wifi5_allowed(100) && !xw_wifi5_allowed(144) && xw_wifi5_allowed(36) && xw_wifi5_allowed(165));
    if (fails) { fprintf(stderr, "%d check(s) failed\n", fails); return 1; }
    printf("xw_proto ok: record, BLE / 802.15.4 / Wi-Fi frames, settings round trip, CRC, clamping, no DFS channels\n");
    return 0;
}
