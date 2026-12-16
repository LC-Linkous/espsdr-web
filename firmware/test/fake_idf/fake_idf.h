// SPDX-License-Identifier: GPL-3.0-only
// A stand-in for the parts of ESP-IDF that firmware/sigsrc and firmware/sniffer
// use, so their real source can be compiled and run on a PC (firmware/test/).
// Declarations follow ESP-IDF's public headers at the commit the project
// builds with; only what the two programs touch is here. The behaviour behind
// them is in fake_idf.c: a clock the test moves, a serial port it scripts, and
// radios that write down what they were asked to do.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// ---- errors, logging, system ----
typedef int esp_err_t;
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NOT_FOUND 0x105
#define ESP_ERR_NOT_SUPPORTED 0x106
#define ESP_ERR_TIMEOUT 0x107
#define ESP_ERR_NVS_NO_FREE_PAGES 0x110d
#define ESP_ERR_NVS_NEW_VERSION_FOUND 0x1110
#define ESP_LOG_NONE 0
void esp_log_level_set(const char *, int);
esp_err_t nvs_flash_init(void);
esp_err_t nvs_flash_erase(void);
void esp_restart(void) __attribute__((noreturn));
int64_t esp_timer_get_time(void);
const char *esp_get_idf_version(void);
esp_err_t esp_netif_init(void);
esp_err_t esp_event_loop_create_default(void);
#ifndef CONFIG_IDF_TARGET
#define CONFIG_IDF_TARGET "esp32c5"
#endif

// ---- FreeRTOS ----
typedef int BaseType_t;
typedef uint32_t TickType_t;
typedef struct fake_queue *QueueHandle_t;
typedef void *SemaphoreHandle_t;
#define pdTRUE 1
#define pdFALSE 0
#define portMAX_DELAY 0xffffffffu
#define pdMS_TO_TICKS(ms) ((TickType_t)(ms))
#define portYIELD_FROM_ISR() ((void)0)
void vTaskDelay(TickType_t);
BaseType_t xTaskCreate(void (*)(void *), const char *, unsigned, void *, int, void *);
QueueHandle_t xQueueCreate(unsigned length, unsigned item_size);
BaseType_t xQueueSend(QueueHandle_t, const void *, TickType_t);
BaseType_t xQueueSendFromISR(QueueHandle_t, const void *, BaseType_t *);
BaseType_t xQueueReceive(QueueHandle_t, void *, TickType_t);
SemaphoreHandle_t xSemaphoreCreateMutex(void);
BaseType_t xSemaphoreTake(SemaphoreHandle_t, TickType_t);
BaseType_t xSemaphoreGive(SemaphoreHandle_t);

// ---- USB Serial/JTAG ----
typedef struct { uint32_t tx_buffer_size, rx_buffer_size; } usb_serial_jtag_driver_config_t;
#define USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT() (usb_serial_jtag_driver_config_t){ 256, 256 }
esp_err_t usb_serial_jtag_driver_install(usb_serial_jtag_driver_config_t *);
int usb_serial_jtag_write_bytes(const void *, size_t, TickType_t);
int usb_serial_jtag_read_bytes(void *, uint32_t, TickType_t);

// ---- flash partitions ----
typedef int esp_partition_type_t;
typedef struct { uint32_t size; } esp_partition_t;
#define ESP_PARTITION_SUBTYPE_ANY 0xff
const esp_partition_t *esp_partition_find_first(esp_partition_type_t, int, const char *);
esp_err_t esp_partition_read(const esp_partition_t *, size_t, void *, size_t);
esp_err_t esp_partition_write(const esp_partition_t *, size_t, const void *, size_t);
esp_err_t esp_partition_erase_range(const esp_partition_t *, size_t, size_t);

// ---- Wi-Fi ----
typedef struct { int unused; } wifi_init_config_t;
#define WIFI_INIT_CONFIG_DEFAULT() { 0 }
typedef enum { WIFI_PHY_RATE_1M_L, WIFI_PHY_RATE_6M, WIFI_PHY_RATE_24M, WIFI_PHY_RATE_54M } wifi_phy_rate_t;
typedef enum { WIFI_PHY_MODE_11B, WIFI_PHY_MODE_11G, WIFI_PHY_MODE_11A } wifi_phy_mode_t;
typedef struct { wifi_phy_mode_t phymode; wifi_phy_rate_t rate; bool ersu; bool dcm; } wifi_tx_rate_config_t;
typedef enum { WIFI_PKT_MGMT, WIFI_PKT_CTRL, WIFI_PKT_DATA, WIFI_PKT_MISC } wifi_promiscuous_pkt_type_t;
enum { WIFI_IF_STA, WIFI_STORAGE_RAM, WIFI_MODE_NULL, WIFI_MODE_STA, WIFI_SECOND_CHAN_NONE, WIFI_PS_NONE, WIFI_BAND_MODE_AUTO };
#define WIFI_PROMIS_FILTER_MASK_MGMT 1u
#define WIFI_PROMIS_FILTER_MASK_CTRL 2u
#define WIFI_PROMIS_FILTER_MASK_DATA 4u
#define WIFI_PROMIS_CTRL_FILTER_MASK_ALL 0xFF800000u
typedef struct { uint32_t filter_mask; } wifi_promiscuous_filter_t;
typedef struct { signed rssi: 8; unsigned rate: 5; unsigned channel: 8; unsigned timestamp: 32; unsigned sig_len: 14; unsigned rx_state: 8; } wifi_pkt_rx_ctrl_t;
typedef struct { wifi_pkt_rx_ctrl_t rx_ctrl; uint8_t payload[0]; } wifi_promiscuous_pkt_t;
typedef void (*wifi_promiscuous_cb_t)(void *, wifi_promiscuous_pkt_type_t);
esp_err_t esp_wifi_init(wifi_init_config_t *);
esp_err_t esp_wifi_set_storage(int);
esp_err_t esp_wifi_set_mode(int);
esp_err_t esp_wifi_start(void);
esp_err_t esp_wifi_stop(void);
esp_err_t esp_wifi_set_ps(int);
esp_err_t esp_wifi_set_band_mode(int);
esp_err_t esp_wifi_set_country_code(const char *, bool);
esp_err_t esp_wifi_config_80211_tx(int, wifi_tx_rate_config_t *);
esp_err_t esp_wifi_set_max_tx_power(int8_t);
esp_err_t esp_wifi_set_channel(uint8_t, int);
esp_err_t esp_wifi_80211_tx(int, const void *, int, bool);
esp_err_t esp_wifi_set_promiscuous(bool);
esp_err_t esp_wifi_set_promiscuous_filter(const wifi_promiscuous_filter_t *);
esp_err_t esp_wifi_set_promiscuous_ctrl_filter(const wifi_promiscuous_filter_t *);
esp_err_t esp_wifi_set_promiscuous_rx_cb(wifi_promiscuous_cb_t);

// ---- BLE (NimBLE host) ----
typedef struct { uint8_t type; uint8_t val[6]; } ble_addr_t;
struct ble_gap_adv_params { uint8_t conn_mode, disc_mode; uint16_t itvl_min, itvl_max; };
struct ble_gap_disc_params { uint16_t itvl, window; uint8_t filter_policy; uint8_t limited: 1, passive: 1, filter_duplicates: 1; };
struct ble_gap_event { uint8_t type; union { struct { uint8_t event_type; uint8_t length_data; int8_t rssi; ble_addr_t addr; const uint8_t *data; } disc; }; };
typedef int ble_gap_event_fn(struct ble_gap_event *, void *);
#define BLE_GAP_CONN_MODE_NON 0
#define BLE_GAP_DISC_MODE_NON 0
#define BLE_GAP_EVENT_DISC 7
#define BLE_HS_FOREVER INT32_MAX
#define BLE_HS_EALREADY 2
struct ble_hs_cfg { void (*sync_cb)(void); };
extern struct ble_hs_cfg ble_hs_cfg;
int ble_hs_util_ensure_addr(int);
int ble_hs_id_infer_auto(int, uint8_t *);
esp_err_t nimble_port_init(void);
void nimble_port_run(void);
void nimble_port_freertos_init(void (*)(void *));
void nimble_port_freertos_deinit(void);
int ble_gap_adv_stop(void);
int ble_gap_adv_set_data(const uint8_t *, int);
int ble_gap_adv_start(uint8_t, const ble_addr_t *, int32_t, const struct ble_gap_adv_params *, ble_gap_event_fn *, void *);
int ble_gap_disc(uint8_t, int32_t, const struct ble_gap_disc_params *, ble_gap_event_fn *, void *);
int ble_gap_disc_active(void);
int ble_gap_disc_cancel(void);

// ---- 802.15.4 ----
typedef int esp_ieee802154_tx_error_t;
typedef struct { bool pending; uint8_t channel; int8_t rssi; uint8_t lqi; uint64_t timestamp; } esp_ieee802154_frame_info_t;
esp_err_t esp_ieee802154_enable(void);
esp_err_t esp_coex_wifi_i154_enable(void);
esp_err_t esp_ieee802154_set_promiscuous(bool);
esp_err_t esp_ieee802154_set_rx_when_idle(bool);
esp_err_t esp_ieee802154_set_panid(uint16_t);
esp_err_t esp_ieee802154_set_txpower(int8_t);
esp_err_t esp_ieee802154_set_channel(uint8_t);
esp_err_t esp_ieee802154_transmit(const uint8_t *, bool);
esp_err_t esp_ieee802154_receive(void);
esp_err_t esp_ieee802154_sleep(void);
esp_err_t esp_ieee802154_receive_handle_done(const uint8_t *);

// ---- RF test functions (esp_phy_cert_test.h) ----
typedef enum { PHY_RATE_1M = 0x0, PHY_RATE_2M = 0x1, PHY_RATE_5M5 = 0x2, PHY_RATE_11M = 0x3, PHY_RATE_6M = 0xb, PHY_RATE_9M = 0xf, PHY_RATE_12M = 0xa, PHY_RATE_18M = 0xe,
    PHY_RATE_24M = 0x9, PHY_RATE_36M = 0xd, PHY_RATE_48M = 0x8, PHY_RATE_54M = 0xc, PHY_RATE_MCS0 = 0x10, PHY_RATE_MCS1, PHY_RATE_MCS2, PHY_RATE_MCS3, PHY_RATE_MCS4,
    PHY_RATE_MCS5, PHY_RATE_MCS6, PHY_RATE_MCS7 } esp_phy_wifi_rate_t;
typedef enum { PHY_BLE_RATE_1M = 0, PHY_BLE_RATE_2M, PHY_BLE_RATE_125K, PHY_BLE_RATE_500k } esp_phy_ble_rate_t;
typedef enum { PHY_BLE_TYPE_1010 = 0, PHY_BLE_TYPE_00001111 = 1, PHY_BLE_TYPE_prbs9 = 2, PHY_BLE_TYPE_00111100 = 4 } esp_phy_ble_type_t;
#define SOC_WIFI_SUPPORTED 1
void esp_wifi_power_domain_on(void);
void esp_phy_rftest_config(uint8_t);
void esp_phy_rftest_init(void);
void esp_phy_test_start_stop(uint8_t);
void esp_phy_wifi_tx(uint32_t chan, esp_phy_wifi_rate_t rate, int8_t backoff, uint32_t length_byte, uint32_t packet_delay, uint32_t packet_num);
void esp_phy_wifi_tx_tone(uint32_t start, uint32_t chan, uint32_t backoff);
void esp_phy_ble_tx(uint32_t txpwr, uint32_t chan, uint32_t len, esp_phy_ble_type_t type, uint32_t syncw, esp_phy_ble_rate_t rate, uint32_t tx_num);
void esp_phy_bt_tx_tone(uint32_t start, uint32_t chan, uint32_t power);
void vTaskDelete(void *);
extern void (*fake_last_task)(void *);   // the function of the task created last, for the test to run

// ---- what a test uses to drive and inspect the fake ----
#include <setjmp.h>
extern int64_t fake_us;                 // the clock
extern int64_t fake_stop_us;            // vTaskDelay past this jumps back to the test (0 = never)
extern jmp_buf fake_back;               // where a task's endless loop returns to: 1 time up, 2 input or queue empty, 3 restart
extern char fake_out[1 << 17];          // everything written to the serial port
extern size_t fake_out_len;
extern const char *fake_in;             // scripted serial input still to be read
extern uint8_t fake_flash[4096];        // the settings partition
extern int fake_z154_tx_err, fake_wifi_tx_err, fake_ble_err;   // make the next calls fail with this code (0 = succeed)
extern int fake_wifi_refuse_channel;    // esp_wifi_set_channel fails for this channel
// A journal of what the radios were asked to do, one entry per call.
typedef struct { int64_t us; char what[20]; int channel; int len; uint8_t data[64]; } fake_event_t;
extern fake_event_t fake_events[8192];
extern int fake_n_events;
int fake_count(const char *what);
void fake_reset_journal(void);
