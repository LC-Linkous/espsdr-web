// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 LC Linkous
#include "xw_proto.h"
#include <string.h>

static void put16(uint8_t *p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put32(uint8_t *p, uint32_t v) { put16(p, (uint16_t)v); put16(p + 2, (uint16_t)(v >> 16)); }
static uint16_t get16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }

void xw_record_write(uint8_t out[XW_RECORD_LEN], const xw_record_t *r)
{
    out[0] = 'X'; out[1] = 'W'; out[2] = XW_PROTO_VERSION; out[3] = r->kind;
    put16(out + 4, r->id); put32(out + 6, r->seq);
    out[10] = (uint8_t)r->power_dbm; out[11] = r->channel;
}

void xw_compact_write(uint8_t out[XW_COMPACT_LEN], const xw_record_t *r)
{
    out[0] = 'X'; out[1] = (uint8_t)r->id; put16(out + 2, (uint16_t)r->seq);
    out[4] = (uint8_t)r->power_dbm; out[5] = r->channel;
}

size_t xw_ble_adv_data(uint8_t out[XW_BLE_ADV_LEN], const xw_record_t *r)
{
    out[0] = 2; out[1] = 0x01; out[2] = 0x04;                 // Flags: BR/EDR not supported, not discoverable
    out[3] = 1 + 2 + XW_RECORD_LEN; out[4] = 0xFF;            // Manufacturer Specific Data
    out[5] = 0xFF; out[6] = 0xFF;                             // company 0xFFFF: reserved for tests
    xw_record_write(out + 7, r);
    return XW_BLE_ADV_LEN;
}

size_t xw_z154_frame(uint8_t out[XW_Z154_BUF_LEN], const xw_record_t *r)
{
    out[0] = XW_Z154_PSDU_LEN;                                // PSDU length, FCS included
    out[1] = 0x01; out[2] = 0x08;                             // frame control 0x0801: data, dst short address, no src
    out[3] = (uint8_t)r->seq;                                 // sequence number
    put16(out + 4, XW_Z154_PAN); put16(out + 6, 0xFFFF);      // destination PAN, broadcast address
    xw_compact_write(out + 8, r);
    return XW_Z154_BUF_LEN;
}

size_t xw_wifi_frame(uint8_t out[XW_WIFI_FRAME_LEN], const xw_record_t *r)
{
    static const uint8_t bcast[6] = { 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF };
    const uint8_t src[6] = { 0x02, 0x58, 0x57, (uint8_t)(r->id >> 8), (uint8_t)r->id, 0x01 };
    out[0] = 0x08; out[1] = 0x00;                             // frame control: data, no flags
    out[2] = 0; out[3] = 0;                                   // duration
    memcpy(out + 4, bcast, 6); memcpy(out + 10, src, 6); memcpy(out + 16, src, 6);
    put16(out + 22, (uint16_t)((r->seq & 0x0FFF) << 4));      // sequence control: 12-bit sequence, fragment 0
    xw_record_write(out + 24, r);
    return XW_WIFI_FRAME_LEN;
}

uint32_t xw_crc32(const uint8_t *data, size_t len)
{
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int b = 0; b < 8; b++) crc = (crc >> 1) ^ (0xEDB88320u & (uint32_t)-(int32_t)(crc & 1));
    }
    return ~crc;
}

bool xw_wifi5_allowed(uint8_t ch)
{
    return ch == 36 || ch == 40 || ch == 44 || ch == 48 || ch == 149 || ch == 153 || ch == 157 || ch == 161 || ch == 165;
}

void xw_config_defaults(xw_config_t *c)
{
    memset(c, 0, sizeof *c);
    c->flags = XW_FLAG_AUTOSTART | XW_FLAG_BLE | XW_FLAG_Z154;   // Wi-Fi is off until it has been proven on the bench
    c->power_dbm = 0;
    c->id = 1;
    c->ble_interval_ms = 100; c->z154_interval_ms = 50; c->wifi_interval_ms = 50;
    c->wifi_rate = XW_WIFI_RATE_1M;
    c->dwell_ds = 20;
    c->z154_channels = (1u << (15 - 11)) | (1u << (20 - 11)) | (1u << (25 - 11)) | (1u << (26 - 11));   // the four between Wi-Fi 1, 6 and 11
    c->wifi24_channels = (1u << 0) | (1u << 5) | (1u << 10);                                             // 1, 6, 11
    c->country[0] = '0'; c->country[1] = '1';
}

void xw_config_clamp(xw_config_t *c)
{
    c->flags &= XW_FLAG_AUTOSTART | XW_FLAG_BLE | XW_FLAG_Z154 | XW_FLAG_WIFI | XW_FLAG_CYCLE;
    if (c->power_dbm < -24) c->power_dbm = -24;
    if (c->power_dbm > 20) c->power_dbm = 20;
#define XW_RANGE(v, lo, hi) do { if ((v) < (lo)) (v) = (lo); if ((v) > (hi)) (v) = (hi); } while (0)
    XW_RANGE(c->ble_interval_ms, 20, 10000);
    XW_RANGE(c->z154_interval_ms, 10, 10000);
    XW_RANGE(c->wifi_interval_ms, 10, 10000);
    XW_RANGE(c->dwell_ds, 2, 250);
#undef XW_RANGE
    if (c->wifi_rate > XW_WIFI_RATE_54M && c->wifi_rate != XW_WIFI_RATE_CYCLE) c->wifi_rate = XW_WIFI_RATE_1M;
    c->wifi24_channels &= 0x1FFF;                             // channels 1 to 13
    for (int i = 0; i < 4; i++) if (!xw_wifi5_allowed(c->wifi5_channels[i])) c->wifi5_channels[i] = 0;
    for (int i = 0; i < 2; i++) {
        char ch = c->country[i];
        if (!((ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z'))) { c->country[0] = '0'; c->country[1] = '1'; break; }
    }
}

void xw_config_write(uint8_t out[XW_CFG_LEN], const xw_config_t *c)
{
    memset(out, 0, XW_CFG_LEN);
    memcpy(out, XW_CFG_MAGIC, 4);
    out[4] = c->flags; out[5] = (uint8_t)c->power_dbm;
    put16(out + 6, c->id);
    put16(out + 8, c->ble_interval_ms); put16(out + 10, c->z154_interval_ms); put16(out + 12, c->wifi_interval_ms);
    out[14] = c->wifi_rate; out[15] = c->dwell_ds;
    put16(out + 16, c->z154_channels); put16(out + 18, c->wifi24_channels);
    memcpy(out + 20, c->wifi5_channels, 4);
    out[24] = (uint8_t)c->country[0]; out[25] = (uint8_t)c->country[1];
    put32(out + 28, xw_crc32(out, 28));
}

bool xw_config_read(xw_config_t *c, const uint8_t in[XW_CFG_LEN])
{
    if (memcmp(in, XW_CFG_MAGIC, 4) != 0) return false;
    uint32_t want = (uint32_t)in[28] | ((uint32_t)in[29] << 8) | ((uint32_t)in[30] << 16) | ((uint32_t)in[31] << 24);
    if (xw_crc32(in, 28) != want) return false;
    c->flags = in[4]; c->power_dbm = (int8_t)in[5];
    c->id = get16(in + 6);
    c->ble_interval_ms = get16(in + 8); c->z154_interval_ms = get16(in + 10); c->wifi_interval_ms = get16(in + 12);
    c->wifi_rate = in[14]; c->dwell_ds = in[15];
    c->z154_channels = get16(in + 16); c->wifi24_channels = get16(in + 18);
    memcpy(c->wifi5_channels, in + 20, 4);
    c->country[0] = (char)in[24]; c->country[1] = (char)in[25];
    xw_config_clamp(c);
    return true;
}
