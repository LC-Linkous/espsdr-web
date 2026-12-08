// SPDX-License-Identifier: GPL-3.0-only
// The sniffer's real source (firmware/sniffer/main/main.c), compiled for a PC
// against fake_idf and run: frames are handed to its receive callbacks the way
// the drivers would, and the lines it prints are checked here and, by
// tests/firmware_host_test.mjs, read with the page's own parser.
//
// The signal source's packets come from firmware/sigsrc/main/xw_proto.c, so
// this also checks that the sniffer's "is it ours" filter and the source
// agree, in C, on all three radios.
#include "../sniffer/main/main.c"
#include "xw_proto.h"
#include <assert.h>

static int checks;
#define CHECK(c) do { checks++; if (!(c)) { fprintf(stderr, "FAILED %s:%d: %s\n", __FILE__, __LINE__, #c); exit(1); } } while (0)

static const char *cmd(const char *text)
{
    static char line[96], reply[600];
    size_t before = fake_out_len;
    snprintf(line, sizeof line, "%s", text);
    if (!setjmp(fake_back)) handle_line(line);
    size_t n = fake_out_len - before; if (n >= sizeof reply) n = sizeof reply - 1;
    memcpy(reply, fake_out + before, n); reply[n] = 0;
    if (n && reply[n - 1] == '\n') reply[n - 1] = 0;
    printf("> %s\n< %s\n", text, reply);
    return reply;
}
// Let the frame task print everything queued; returns what it printed.
static const char *drain(void)
{
    static char text[1 << 15];
    size_t before = fake_out_len;
    if (!setjmp(fake_back)) frame_task(NULL);
    size_t n = fake_out_len - before; if (n >= sizeof text) n = sizeof text - 1;
    memcpy(text, fake_out + before, n); text[n] = 0;
    fputs(text, stdout);
    return text;
}
static int lines(const char *s) { int n = 0; for (; *s; s++) n += *s == '\n'; return n; }
static bool starts(const char *s, const char *prefix) { return !strncmp(s, prefix, strlen(prefix)); }

// The three ways a frame reaches the sniffer.
static void hear_wifi(const uint8_t *frame, int len, int ch, int rssi)
{
    static union { wifi_promiscuous_pkt_t p; uint8_t raw[sizeof(wifi_promiscuous_pkt_t) + 400]; } u;
    memset(&u, 0, sizeof u);
    u.p.rx_ctrl.rssi = rssi; u.p.rx_ctrl.channel = (unsigned)ch; u.p.rx_ctrl.sig_len = (unsigned)len + 4;   // on the air it has a 4-byte checksum
    memcpy(u.p.payload, frame, (size_t)len);
    wifi_rx(&u.p, WIFI_PKT_DATA);
}
static void hear_ble(const uint8_t *adv, int len, int rssi)
{
    struct ble_gap_event ev = { .type = BLE_GAP_EVENT_DISC };
    ev.disc.event_type = 3; ev.disc.length_data = (uint8_t)len; ev.disc.rssi = (int8_t)rssi; ev.disc.data = adv;
    ev.disc.addr = (ble_addr_t){ .type = 1, .val = { 0x11, 0x22, 0x33, 0x44, 0x55, 0xc6 } };
    ble_event(&ev, NULL);
}
static void hear_z154(const uint8_t *tx_buffer, int ch, int rssi)
{
    // what the driver hands over: the length byte, the frame, and RSSI + LQI where the checksum was
    static uint8_t rx[130];
    memcpy(rx, tx_buffer, (size_t)tx_buffer[0] - 1); rx[tx_buffer[0] - 1] = (uint8_t)rssi; rx[tx_buffer[0]] = 200;
    esp_ieee802154_frame_info_t info = { .channel = (uint8_t)ch, .rssi = (int8_t)rssi, .lqi = 200 };
    esp_ieee802154_receive_done(rx, &info);
}

int main(void)
{
    const xw_record_t rec = { .kind = XW_KIND_BLE, .id = 0x1234, .seq = 77, .power_dbm = -4, .channel = 15 };
    uint8_t adv[XW_BLE_ADV_LEN], zf[XW_Z154_BUF_LEN], wf[XW_WIFI_FRAME_LEN];
    xw_ble_adv_data(adv, &rec);
    xw_record_t r2 = rec; r2.kind = XW_KIND_Z154; xw_z154_frame(zf, &r2);
    xw_record_t r3 = rec; r3.kind = XW_KIND_WIFI; r3.channel = 6; xw_wifi_frame(wf, &r3);
    static const uint8_t beacon[40] = { 0x80, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f };
    static const uint8_t other_adv[] = { 0x02, 0x01, 0x06, 0x03, 0x03, 0xaa, 0xfe };
    static const uint8_t other_z[] = { 12, 0x41, 0x88, 0x01, 0x34, 0x12, 0xff, 0xff, 0x01, 0x00, 0xaa };     // length 12: 10 bytes + checksum

    // ---- power-up: says what it is, listens to nothing ----
    app_main();
    CHECK(starts(fake_out, "XWSNF 1 "));
    CHECK(mode == MODE_OFF && fake_n_events == 0);
    CHECK(!strcmp(cmd("SYNC 42"), "SYNC 42"));
    CHECK(starts(cmd("INFO"), "XWSNF 1 ")); CHECK(strstr(cmd("CAPS"), "Z154") && strstr(fake_out, "WIFI5"));
    cmd("VERSION?");
    // frames arriving while not listening are ignored
    hear_wifi(beacon, sizeof beacon, 6, -70); hear_ble(adv, sizeof adv, -50); hear_z154(zf, 15, -40);
    CHECK(lines(drain()) == 0 && seen == 0);

    // ---- 802.15.4 ----
    CHECK(!strcmp(cmd("Z154 15"), "OK Z154 15"));
    CHECK(fake_count("z154_enable") == 1 && fake_count("z154_rx") == 1 && mode == MODE_Z154 && channel == 15);
    fake_us = 5000000;
    hear_z154(zf, 15, -41); hear_z154(other_z, 15, -60);
    {
        const char *out = drain();
        CHECK(lines(out) == 2 && starts(out, "F Z 5000000 15 -41 200 0 15 0108"));
        CHECK(strstr(out, "F Z 5000000 15 -60 200 0 12 4188013412ffff0100aa\n"));
        CHECK(fake_count("z154_rx_done") >= 3);                  // every frame is handed back to the driver, listening or not
    }
    CHECK(starts(cmd("Z154 27"), "ERR")); CHECK(mode == MODE_Z154);

    // ---- BLE: 802.15.4 is put to sleep first ----
    CHECK(!strcmp(cmd("BLE"), "OK BLE"));
    CHECK(fake_count("z154_sleep") == 1 && fake_count("ble_scan") == 1 && mode == MODE_BLE);
    { int i = fake_n_events - 1; while (strcmp(fake_events[i].what, "ble_scan")) i--; CHECK(fake_events[i].data[0] == 1 && fake_events[i].data[1] == 0); }   // passive, and no duplicate filtering
    hear_ble(adv, sizeof adv, -52); hear_ble(other_adv, sizeof other_adv, -80);
    hear_z154(zf, 15, -41);                                      // a late 802.15.4 frame is not reported as BLE
    {
        const char *out = drain();
        CHECK(lines(out) == 2 && starts(out, "F B 5000000 0 -52 3 1 25 1122334455c6020104"));
        CHECK(strstr(out, "0fffffff5857"));
    }

    // ---- Wi-Fi: scanning is cancelled first; a refused channel is reported and nothing is left listening ----
    CHECK(!strcmp(cmd("WIFI 6"), "OK WIFI 6"));
    CHECK(fake_count("ble_scan_stop") == 1 && fake_count("wifi_promisc_on") == 1 && mode == MODE_WIFI);
    hear_wifi(wf, sizeof wf, 6, -38); hear_wifi(beacon, sizeof beacon, 6, -71);
    {
        const char *out = drain();
        CHECK(lines(out) == 2 && starts(out, "F W 5000000 6 -38 0 0 40 08000000ffffffffffff025857"));
    }
    fake_wifi_refuse_channel = 13;
    CHECK(starts(cmd("WIFI 13"), "ERR WIFI 13 0x3002")); CHECK(mode == MODE_OFF);
    CHECK(strstr(cmd("STATUS?"), "\"mode\":\"off\"") && strstr(fake_out, "\"err\":12290"));
    fake_wifi_refuse_channel = 0;
    CHECK(starts(cmd("WIFI 0"), "ERR")); CHECK(starts(cmd("WIFI 200"), "ERR"));
    CHECK(!strcmp(cmd("WIFI 149"), "OK WIFI 149"));              // 5 GHz on a chip that has it
    CHECK(fake_count("wifi_init") == 1);                         // the driver is brought up once
    CHECK(strstr(cmd("STATUS?"), "\"err\":0,"));                    // a later success clears the error

    // ---- signal source only: all three radios' own packets pass, everything else is counted and left out ----
    CHECK(!strcmp(cmd("FILTER XW"), "OK FILTER XW"));
    CHECK(!strcmp(cmd("WIFI 6"), "OK WIFI 6"));
    hear_wifi(wf, sizeof wf, 6, -38); hear_wifi(beacon, sizeof beacon, 6, -71); hear_wifi(beacon, sizeof beacon, 6, -71);
    CHECK(lines(drain()) == 1 && seen == 3 && filtered == 2);
    cmd("BLE"); hear_ble(adv, sizeof adv, -52); hear_ble(other_adv, sizeof other_adv, -80);
    CHECK(lines(drain()) == 1 && filtered == 1);
    cmd("Z154 20"); hear_z154(zf, 20, -41); hear_z154(other_z, 20, -60);
    CHECK(lines(drain()) == 1 && filtered == 1);
    CHECK(strstr(cmd("STATUS?"), "\"filter\":\"xw\"") && strstr(fake_out, "\"filtered\":1"));
    CHECK(starts(cmd("FILTER SOME"), "ERR")); CHECK(!strcmp(cmd("FILTER ALL"), "OK FILTER ALL"));

    // ---- a short frame start: the line says the true length, carries only the start ----
    CHECK(!strcmp(cmd("SNAP 16"), "OK SNAP 16")); CHECK(starts(cmd("SNAP 4"), "ERR")); CHECK(starts(cmd("SNAP 999"), "ERR"));
    cmd("WIFI 6"); hear_wifi(wf, sizeof wf, 6, -38);
    CHECK(!strcmp(drain(), "F W 5000000 6 -38 0 0 40 08000000ffffffffffff025857123401\n"));
    cmd("SNAP 256");

    // ---- busier than the link: the queue fills, the rest are counted as dropped, nothing is corrupted ----
    for (int k = 0; k < QUEUE_LEN + 10; k++) hear_wifi(beacon, sizeof beacon, 6, -70 - k % 5);
    CHECK(seen == (uint32_t)QUEUE_LEN + 10 + 1 && dropped == 10);
    CHECK(lines(drain()) == QUEUE_LEN);
    CHECK(strstr(cmd("STATUS?"), "\"dropped\":10"));
    // the longest frame the radio can deliver does not overrun anything (run under the address sanitizer)
    {
        static uint8_t big[400]; memset(big, 0xab, sizeof big);
        hear_wifi(big, sizeof big, 6, -30);
        static uint8_t zbig[130]; memset(zbig, 0xcd, sizeof zbig); zbig[0] = 127;
        cmd("Z154 11"); hear_z154(zbig, 11, -30);
        static uint8_t advbig[255]; memset(advbig, 0xee, sizeof advbig);
        cmd("BLE"); hear_ble(advbig, 255, -30);
        const char *out = drain();
        CHECK(lines(out) == 3);                                  // frames already queued are still printed after the mode changes
        CHECK(strstr(out, "F W 5000000 6 -30 0 0 404 abab") && strstr(out, "F Z 5000000 11 -30 200 0 127 cdcd") && strstr(out, "F B 5000000 0 -30 3 1 261 1122334455c6eeee"));
        CHECK(strlen(strstr(out, "F B ")) == strlen("F B 5000000 0 -30 3 1 261 ") + 2 * 256 + 1);   // cut to the 256-byte frame start
    }

    // ---- OFF, and RESET restarts ----
    CHECK(!strcmp(cmd("OFF"), "OK OFF")); CHECK(mode == MODE_OFF && fake_count("ble_scan_stop") >= 2);
    CHECK(starts(cmd("NOPE"), "ERR command"));
    static char reset[] = "RESET";
    const int how = setjmp(fake_back);
    if (!how) handle_line(reset);
    CHECK(how == 3);

    printf("sniffer host test ok: %d checks\n", checks);
    return 0;
}
