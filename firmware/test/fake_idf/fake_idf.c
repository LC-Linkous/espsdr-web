// SPDX-License-Identifier: GPL-3.0-only
// The behaviour behind fake_idf.h: see there.
#include "fake_idf.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int64_t fake_us, fake_stop_us;
jmp_buf fake_back;
char fake_out[1 << 17];
size_t fake_out_len;
const char *fake_in = "";
uint8_t fake_flash[4096];
int fake_z154_tx_err, fake_wifi_tx_err, fake_ble_err, fake_wifi_refuse_channel;
fake_event_t fake_events[8192];
int fake_n_events;
struct ble_hs_cfg ble_hs_cfg;

static int z_channel, wifi_channel;
static void note(const char *what, int channel, const void *data, int len)
{
    if (fake_n_events >= (int)(sizeof fake_events / sizeof fake_events[0])) { fprintf(stderr, "fake_idf: journal full\n"); exit(2); }
    fake_event_t *e = &fake_events[fake_n_events++];
    memset(e, 0, sizeof *e);
    e->us = fake_us; snprintf(e->what, sizeof e->what, "%s", what); e->channel = channel;
    e->len = len; if (data && len > 0) memcpy(e->data, data, len > 64 ? 64 : len);
}
int fake_count(const char *what) { int n = 0; for (int i = 0; i < fake_n_events; i++) n += !strcmp(fake_events[i].what, what); return n; }
void fake_reset_journal(void) { fake_n_events = 0; }

// ---- system ----
void esp_log_level_set(const char *t, int l) { (void)t; (void)l; }
esp_err_t nvs_flash_init(void) { return ESP_OK; }
esp_err_t nvs_flash_erase(void) { return ESP_OK; }
void esp_restart(void) { longjmp(fake_back, 3); }
int64_t esp_timer_get_time(void) { return fake_us; }
const char *esp_get_idf_version(void) { return "fake-idf"; }
esp_err_t esp_netif_init(void) { return ESP_OK; }
esp_err_t esp_event_loop_create_default(void) { return ESP_OK; }

// ---- FreeRTOS: tasks are not run; the test calls their functions and gets control back by longjmp ----
void vTaskDelay(TickType_t ms) { fake_us += (int64_t)ms * 1000; if (fake_stop_us && fake_us >= fake_stop_us) longjmp(fake_back, 1); }
void (*fake_last_task)(void *);
BaseType_t xTaskCreate(void (*f)(void *), const char *n, unsigned s, void *a, int p, void *h) { (void)n; (void)s; (void)a; (void)p; (void)h; fake_last_task = f; return pdTRUE; }
void vTaskDelete(void *t) { (void)t; }
struct fake_queue { unsigned length, size, count, head; uint8_t *items; };
QueueHandle_t xQueueCreate(unsigned length, unsigned size) { struct fake_queue *q = calloc(1, sizeof *q); q->length = length; q->size = size; q->items = calloc(length, size); return q; }
BaseType_t xQueueSend(QueueHandle_t q, const void *item, TickType_t t)
{
    (void)t;
    if (q->count == q->length) return pdFALSE;
    memcpy(q->items + ((q->head + q->count) % q->length) * q->size, item, q->size); q->count++;
    return pdTRUE;
}
BaseType_t xQueueSendFromISR(QueueHandle_t q, const void *item, BaseType_t *woke) { if (woke) *woke = pdFALSE; return xQueueSend(q, item, 0); }
BaseType_t xQueueReceive(QueueHandle_t q, void *item, TickType_t t)
{
    (void)t;
    if (!q->count) longjmp(fake_back, 2);                       // a real task would sleep here: hand control back to the test
    memcpy(item, q->items + q->head * q->size, q->size); q->head = (q->head + 1) % q->length; q->count--;
    return pdTRUE;
}
SemaphoreHandle_t xSemaphoreCreateMutex(void) { return (void *)1; }
BaseType_t xSemaphoreTake(SemaphoreHandle_t s, TickType_t t) { (void)s; (void)t; return pdTRUE; }
BaseType_t xSemaphoreGive(SemaphoreHandle_t s) { (void)s; return pdTRUE; }

// ---- serial ----
esp_err_t usb_serial_jtag_driver_install(usb_serial_jtag_driver_config_t *c) { (void)c; return ESP_OK; }
int usb_serial_jtag_write_bytes(const void *d, size_t n, TickType_t t)
{
    (void)t;
    if (fake_out_len + n >= sizeof fake_out) { fprintf(stderr, "fake_idf: serial output full\n"); exit(2); }
    memcpy(fake_out + fake_out_len, d, n); fake_out_len += n; fake_out[fake_out_len] = 0;
    return (int)n;
}
int usb_serial_jtag_read_bytes(void *d, uint32_t n, TickType_t t)
{
    (void)n; (void)t;
    if (!*fake_in) longjmp(fake_back, 2);
    *(uint8_t *)d = (uint8_t)*fake_in++;
    return 1;
}

// ---- flash ----
static const esp_partition_t part = { .size = sizeof fake_flash };
const esp_partition_t *esp_partition_find_first(esp_partition_type_t type, int sub, const char *label) { (void)sub; return type == 0x40 && label && !strcmp(label, "xwcfg") ? &part : NULL; }
esp_err_t esp_partition_read(const esp_partition_t *p, size_t off, void *d, size_t n) { (void)p; memcpy(d, fake_flash + off, n); return ESP_OK; }
esp_err_t esp_partition_write(const esp_partition_t *p, size_t off, const void *d, size_t n)
{
    (void)p;
    for (size_t i = 0; i < n; i++) fake_flash[off + i] &= ((const uint8_t *)d)[i];      // flash can only clear bits: a write without an erase shows
    return ESP_OK;
}
esp_err_t esp_partition_erase_range(const esp_partition_t *p, size_t off, size_t n) { (void)p; memset(fake_flash + off, 0xff, n); return ESP_OK; }

// ---- Wi-Fi ----
static bool wifi_started;
esp_err_t esp_wifi_init(wifi_init_config_t *c) { (void)c; note("wifi_init", 0, NULL, 0); return ESP_OK; }
esp_err_t esp_wifi_set_storage(int s) { (void)s; return ESP_OK; }
esp_err_t esp_wifi_set_mode(int m) { (void)m; return ESP_OK; }
esp_err_t esp_wifi_start(void) { wifi_started = true; note("wifi_start", 0, NULL, 0); return ESP_OK; }
esp_err_t esp_wifi_stop(void) { wifi_started = false; note("wifi_stop", 0, NULL, 0); return ESP_OK; }
esp_err_t esp_wifi_set_ps(int p) { (void)p; return ESP_OK; }
esp_err_t esp_wifi_set_band_mode(int b) { (void)b; return ESP_OK; }
esp_err_t esp_wifi_set_country_code(const char *cc, bool x) { (void)x; note("wifi_country", 0, cc, 2); return ESP_OK; }
esp_err_t esp_wifi_config_80211_tx(int ifx, wifi_tx_rate_config_t *c)
{
    (void)ifx;
    if (wifi_started) return ESP_FAIL;                           // the real call is only allowed between init and start
    const uint8_t d[2] = { (uint8_t)c->phymode, (uint8_t)c->rate }; note("wifi_rate", 0, d, 2); return ESP_OK;
}
esp_err_t esp_wifi_set_max_tx_power(int8_t q) { note("wifi_power", q, NULL, 0); return ESP_OK; }
esp_err_t esp_wifi_set_channel(uint8_t ch, int second) { (void)second; if (ch == fake_wifi_refuse_channel) return 0x3002; wifi_channel = ch; return ESP_OK; }
esp_err_t esp_wifi_80211_tx(int ifx, const void *d, int len, bool seq)
{
    (void)ifx; (void)seq;
    if (!wifi_started) return ESP_FAIL;
    if (fake_wifi_tx_err) return fake_wifi_tx_err;
    note("wifi_tx", wifi_channel, d, len); return ESP_OK;
}
esp_err_t esp_wifi_set_promiscuous(bool on) { note(on ? "wifi_promisc_on" : "wifi_promisc_off", 0, NULL, 0); return ESP_OK; }
esp_err_t esp_wifi_set_promiscuous_filter(const wifi_promiscuous_filter_t *f) { (void)f; return ESP_OK; }
esp_err_t esp_wifi_set_promiscuous_ctrl_filter(const wifi_promiscuous_filter_t *f) { (void)f; return ESP_OK; }
esp_err_t esp_wifi_set_promiscuous_rx_cb(wifi_promiscuous_cb_t cb) { (void)cb; return ESP_OK; }

// ---- BLE ----
static bool scanning;
int ble_hs_util_ensure_addr(int p) { (void)p; return 0; }
int ble_hs_id_infer_auto(int p, uint8_t *type) { (void)p; *type = 1; return 0; }
esp_err_t nimble_port_init(void) { return fake_ble_err; }
void nimble_port_run(void) { }
void nimble_port_freertos_init(void (*host)(void *)) { (void)host; if (ble_hs_cfg.sync_cb) ble_hs_cfg.sync_cb(); }     // the stack comes up at once
void nimble_port_freertos_deinit(void) { }
int ble_gap_adv_stop(void) { note("ble_adv_stop", 0, NULL, 0); return 0; }
int ble_gap_adv_set_data(const uint8_t *d, int n) { if (fake_ble_err) return fake_ble_err; note("ble_adv_data", 0, d, n); return 0; }
int ble_gap_adv_start(uint8_t own, const ble_addr_t *dir, int32_t dur, const struct ble_gap_adv_params *p, ble_gap_event_fn *cb, void *arg)
{
    (void)own; (void)dir; (void)dur; (void)cb; (void)arg;
    const uint8_t d[4] = { (uint8_t)p->itvl_min, (uint8_t)(p->itvl_min >> 8), (uint8_t)p->itvl_max, (uint8_t)(p->itvl_max >> 8) };
    note("ble_adv_start", 0, d, 4); return 0;
}
int ble_gap_disc(uint8_t own, int32_t dur, const struct ble_gap_disc_params *p, ble_gap_event_fn *cb, void *arg)
{
    (void)own; (void)dur; (void)cb; (void)arg;
    if (scanning) return BLE_HS_EALREADY;
    const uint8_t d[2] = { p->passive, p->filter_duplicates }; note("ble_scan", 0, d, 2); scanning = true; return 0;
}
int ble_gap_disc_active(void) { return scanning; }
int ble_gap_disc_cancel(void) { scanning = false; note("ble_scan_stop", 0, NULL, 0); return 0; }

// ---- 802.15.4 ----
__attribute__((weak)) void esp_ieee802154_transmit_done(const uint8_t *frame, const uint8_t *ack, esp_ieee802154_frame_info_t *info);
__attribute__((weak)) void esp_ieee802154_transmit_failed(const uint8_t *frame, esp_ieee802154_tx_error_t error);
esp_err_t esp_ieee802154_enable(void) { note("z154_enable", 0, NULL, 0); return ESP_OK; }
esp_err_t esp_coex_wifi_i154_enable(void) { return ESP_OK; }
esp_err_t esp_ieee802154_set_promiscuous(bool on) { (void)on; return ESP_OK; }
esp_err_t esp_ieee802154_set_rx_when_idle(bool on) { (void)on; return ESP_OK; }
esp_err_t esp_ieee802154_set_panid(uint16_t pan) { (void)pan; return ESP_OK; }
esp_err_t esp_ieee802154_set_txpower(int8_t p) { note("z154_power", p, NULL, 0); return ESP_OK; }
esp_err_t esp_ieee802154_set_channel(uint8_t ch) { z_channel = ch; return ESP_OK; }
esp_err_t esp_ieee802154_transmit(const uint8_t *frame, bool cca)
{
    (void)cca;
    if (fake_z154_tx_err) { if (esp_ieee802154_transmit_failed) esp_ieee802154_transmit_failed(frame, fake_z154_tx_err); return ESP_OK; }
    note("z154_tx", z_channel, frame, frame[0] - 1);              // length byte, then the frame without the checksum the radio adds
    if (esp_ieee802154_transmit_done) esp_ieee802154_transmit_done(frame, NULL, NULL);
    return ESP_OK;
}
esp_err_t esp_ieee802154_receive(void) { note("z154_rx", z_channel, NULL, 0); return ESP_OK; }
esp_err_t esp_ieee802154_sleep(void) { note("z154_sleep", 0, NULL, 0); return ESP_OK; }
esp_err_t esp_ieee802154_receive_handle_done(const uint8_t *f) { (void)f; note("z154_rx_done", 0, NULL, 0); return ESP_OK; }

// ---- RF test functions: the journal's channel is the channel, data[0..] the other arguments ----
static bool rftest_ready;
void esp_wifi_power_domain_on(void) { note("rf_power_on", 0, NULL, 0); }
void esp_phy_rftest_config(uint8_t c) { note("rf_config", c, NULL, 0); }
void esp_phy_rftest_init(void) { rftest_ready = true; note("rf_init", 0, NULL, 0); }
void esp_phy_test_start_stop(uint8_t v) { note(v ? "rf_test_start" : "rf_test_stop", v, NULL, 0); }
void esp_phy_wifi_tx(uint32_t chan, esp_phy_wifi_rate_t rate, int8_t backoff, uint32_t len, uint32_t delay, uint32_t num)
{
    const uint8_t d[8] = { (uint8_t)rate, (uint8_t)backoff, (uint8_t)len, (uint8_t)(len >> 8), (uint8_t)delay, (uint8_t)(delay >> 8), (uint8_t)num, rftest_ready };
    note("rf_wifi_pkt", (int)chan, d, 8);
}
void esp_phy_wifi_tx_tone(uint32_t start, uint32_t chan, uint32_t backoff) { const uint8_t d[2] = { (uint8_t)backoff, rftest_ready }; note(start ? "rf_wifi_tone_on" : "rf_wifi_tone_off", (int)chan, d, 2); }
void esp_phy_ble_tx(uint32_t pwr, uint32_t chan, uint32_t len, esp_phy_ble_type_t type, uint32_t syncw, esp_phy_ble_rate_t rate, uint32_t num)
{
    (void)syncw;
    const uint8_t d[5] = { (uint8_t)pwr, (uint8_t)len, (uint8_t)type, (uint8_t)rate, (uint8_t)num }; note("rf_ble_pkt", (int)chan, d, 5);
}
void esp_phy_bt_tx_tone(uint32_t start, uint32_t chan, uint32_t power) { const uint8_t d[2] = { (uint8_t)power, rftest_ready }; note(start ? "rf_ble_tone_on" : "rf_ble_tone_off", (int)chan, d, 2); }
