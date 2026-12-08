// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 LC Linkous
//
// espsdr-web signal source: what goes on the air and what is stored in flash.
// Plain C with no ESP-IDF in it, so the same file is compiled into the
// firmware and into a test program on a PC (firmware/sigsrc/test/). The page
// has its own implementation (web/js/decode/xwsource.js); the two are held
// together by fixtures/xwsrc_vectors.json, which the PC test writes and the
// JavaScript test reads.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define XW_PROTO_VERSION 1

// ---- the record every test packet carries ----
// Full form (BLE, Wi-Fi), 12 bytes:
//   'X' 'W'  version  kind  id_lo id_hi  seq (u32 LE)  power (i8, dBm)  channel
// Compact form (802.15.4, where every byte is 32 us of airtime), 6 bytes:
//   'X'  id_lo  seq (u16 LE)  power (i8, dBm)  channel
// power 127 = "not set by this firmware" (the radio's default was used).
#define XW_KIND_BLE  1
#define XW_KIND_Z154 2
#define XW_KIND_WIFI 3
#define XW_POWER_UNSET 127
#define XW_RECORD_LEN 12
#define XW_COMPACT_LEN 6

typedef struct {
    uint8_t kind;
    uint16_t id;
    uint32_t seq;
    int8_t power_dbm;
    uint8_t channel;      // 0 when the radio picks (BLE advertises on 37, 38 and 39 with one payload)
} xw_record_t;

void xw_record_write(uint8_t out[XW_RECORD_LEN], const xw_record_t *r);
void xw_compact_write(uint8_t out[XW_COMPACT_LEN], const xw_record_t *r);

// ---- frames ----
// BLE advertising data: Flags, then Manufacturer Specific Data with company
// 0xFFFF (reserved for tests) and the record. Returns the length (19).
#define XW_BLE_ADV_LEN 19
size_t xw_ble_adv_data(uint8_t out[XW_BLE_ADV_LEN], const xw_record_t *r);

// 802.15.4: a data frame to PAN 0x5758 ("XW"), short address 0xFFFF, no source
// address, no ack request, carrying the compact record. `out` is what
// esp_ieee802154_transmit() takes: a length byte (PSDU length including the
// 2-byte FCS the radio appends), then header and payload. Returns bytes written (14).
#define XW_Z154_PAN 0x5758
#define XW_Z154_BUF_LEN 14
#define XW_Z154_PSDU_LEN 15
size_t xw_z154_frame(uint8_t out[XW_Z154_BUF_LEN], const xw_record_t *r);

// Wi-Fi: a non-QoS data frame, broadcast, from the locally administered
// address 02:58:57:<id_hi>:<id_lo>:01, carrying the record as its body. No FCS
// (the radio appends it). Returns the length (36).
#define XW_WIFI_FRAME_LEN 36
size_t xw_wifi_frame(uint8_t out[XW_WIFI_FRAME_LEN], const xw_record_t *r);

// ---- settings stored in flash (the "xwcfg" partition, also written by the page when flashing) ----
#define XW_CFG_LEN 32
#define XW_CFG_MAGIC "XWC1"
#define XW_FLAG_AUTOSTART 0x01   // transmit from power-up; off = stay silent until START
#define XW_FLAG_BLE       0x02
#define XW_FLAG_Z154      0x04
#define XW_FLAG_WIFI      0x08
#define XW_FLAG_CYCLE     0x10   // one signal type at a time instead of all at once
#define XW_WIFI_RATE_1M   0
#define XW_WIFI_RATE_6M   1
#define XW_WIFI_RATE_24M  2
#define XW_WIFI_RATE_54M  3
#define XW_WIFI_RATE_CYCLE 255   // step through the rates, one per dwell

typedef struct {
    uint8_t flags;
    int8_t power_dbm;             // 802.15.4 and Wi-Fi; BLE uses its default
    uint16_t id;
    uint16_t ble_interval_ms;
    uint16_t z154_interval_ms;
    uint16_t wifi_interval_ms;
    uint8_t wifi_rate;
    uint8_t dwell_ds;             // tenths of a second per step when cycling
    uint16_t z154_channels;       // bit k = channel 11 + k
    uint16_t wifi24_channels;     // bit k = channel 1 + k
    uint8_t wifi5_channels[4];    // channel numbers, 0 = unused. Only 36-48 and 149-165 are ever used (no DFS channels).
    char country[2];              // Wi-Fi country code, "01" = world-safe
} xw_config_t;

void xw_config_defaults(xw_config_t *c);
void xw_config_write(uint8_t out[XW_CFG_LEN], const xw_config_t *c);
// false if the magic or CRC is wrong (an erased flash, for instance): use the defaults.
bool xw_config_read(xw_config_t *c, const uint8_t in[XW_CFG_LEN]);
// Force every field into its allowed range (called after reading and after every command).
void xw_config_clamp(xw_config_t *c);
// A 5 GHz channel this firmware may transmit on: 36-48 and 149-165 only.
bool xw_wifi5_allowed(uint8_t channel);
uint32_t xw_crc32(const uint8_t *data, size_t len);
