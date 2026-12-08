// SPDX-License-Identifier: GPL-3.0-only
// The signal source's real source (firmware/sigsrc/main/main.c), compiled for
// a PC against fake_idf and run: what does it hand to the radios, and when?
// Checks the schedule, the one-at-a-time mode, every command, saved settings
// and failure counting. Prints the serial replies it saw; the Node test
// (tests/firmware_host_test.mjs) reads those with the page's own code.
//
//   firmware/test/run.sh        (or see that script for the compiler line)
#include "../sigsrc/main/main.c"
#include <assert.h>

static int checks;
#define CHECK(c) do { checks++; if (!(c)) { fprintf(stderr, "FAILED %s:%d: %s\n", __FILE__, __LINE__, #c); exit(1); } } while (0)

// Let the transmit task run for this long on the fake clock.
static void run_ms(int ms)
{
    fake_stop_us = fake_us + (int64_t)ms * 1000;
    if (!setjmp(fake_back)) tx_task(NULL);
    fake_stop_us = 0;
}
// Send one command line the way the console task would; returns the reply (the last line written).
static const char *cmd(const char *text)
{
    static char line[160], reply[1100];
    size_t before = fake_out_len;
    snprintf(line, sizeof line, "%s", text);
    if (!setjmp(fake_back)) handle_line(line);
    size_t n = fake_out_len - before; if (n >= sizeof reply) n = sizeof reply - 1;
    memcpy(reply, fake_out + before, n); reply[n] = 0;
    if (n && reply[n - 1] == '\n') reply[n - 1] = 0;
    printf("> %s\n< %s\n", text, reply);
    return reply;
}
static bool starts(const char *s, const char *prefix) { return !strncmp(s, prefix, strlen(prefix)); }
// Journal entries of one kind since the journal was last reset.
static fake_event_t *nth(const char *what, int n) { for (int i = 0; i < fake_n_events; i++) if (!strcmp(fake_events[i].what, what) && n-- == 0) return &fake_events[i]; return NULL; }

int main(void)
{
    memset(fake_flash, 0xff, sizeof fake_flash);

    // ---- power-up with nothing stored: defaults, transmitting at once ----
    app_main();
    CHECK(strstr(fake_out, "XWSRC 1 ") && strstr(fake_out, "settings=defaults"));
    CHECK(running);
    fake_reset_journal();
    run_ms(2000);
    const int ble_n = fake_count("ble_adv_data"), z_n = fake_count("z154_tx");
    CHECK(ble_n >= 19 && ble_n <= 21);                           // every 100 ms
    CHECK(z_n >= 38 && z_n <= 41);                               // every 50 ms
    CHECK(fake_count("wifi_tx") == 0 && fake_count("wifi_init") == 0);   // Wi-Fi is off unless asked for
    CHECK(fake_count("ble_adv_start") == 1);                     // advertising starts once; after that only its data changes
    // the bytes are exactly what xw_proto builds, with the sequence number counting up
    for (int k = 0; k < 3; k++) {
        uint8_t want[XW_BLE_ADV_LEN];
        const xw_record_t r = { .kind = XW_KIND_BLE, .id = 1, .seq = (uint32_t)k, .power_dbm = XW_POWER_UNSET, .channel = 0 };
        xw_ble_adv_data(want, &r);
        CHECK(nth("ble_adv_data", k)->len == XW_BLE_ADV_LEN && !memcmp(nth("ble_adv_data", k)->data, want, XW_BLE_ADV_LEN));
    }
    // 802.15.4 goes round its channels 15, 20, 25, 26, one frame each, the channel written in the frame
    static const int round[4] = { 15, 20, 25, 26 };
    int at = -1; for (int i = 0; i < 4; i++) if (nth("z154_tx", 0)->channel == round[i]) at = i;
    CHECK(at >= 0);
    for (int k = 0; k < 12; k++) {
        const fake_event_t *e = nth("z154_tx", k);
        uint8_t want[XW_Z154_BUF_LEN];
        const xw_record_t r = { .kind = XW_KIND_Z154, .id = 1, .seq = (uint32_t)k, .power_dbm = 0, .channel = (uint8_t)round[(at + k) % 4] };
        xw_z154_frame(want, &r);
        CHECK(e->channel == round[(at + k) % 4]);
        CHECK(e->len == XW_Z154_BUF_LEN && !memcmp(e->data, want, XW_Z154_BUF_LEN));
        if (k) CHECK(e->us - nth("z154_tx", k - 1)->us == 50000);
    }
    CHECK(ble.sent == (uint32_t)ble_n && z154.sent == (uint32_t)z_n && !ble.failed && !z154.failed);
    cmd("STATUS?");

    // ---- identity and the resync an ESP-SDR client sends ----
    CHECK(!strcmp(cmd("SYNC 1796512345678"), "SYNC 1796512345678"));
    CHECK(starts(cmd("INFO"), "XWSRC 1 "));
    CHECK(strstr(cmd("CAPS"), " Z154"));
    cmd("VERSION?");

    // ---- STOP and START ----
    CHECK(!strcmp(cmd("STOP"), "OK STOP"));
    fake_reset_journal(); run_ms(1000);
    CHECK(fake_count("ble_adv_data") == 0 && fake_count("z154_tx") == 0);
    CHECK(fake_count("ble_adv_stop") == 1);                      // advertising is really stopped, not just left with old data
    CHECK(!strcmp(cmd("START"), "OK START"));
    fake_reset_journal(); run_ms(500);
    CHECK(fake_count("ble_adv_data") >= 4 && fake_count("ble_adv_start") == 1);

    // ---- one signal type at a time: BLE, 802.15.4 and Wi-Fi take turns of one second ----
    CHECK(starts(cmd("WIFI ON 20"), "OK"));
    CHECK(starts(cmd("CYCLE ON 10"), "OK"));
    fake_reset_journal(); run_ms(6000);
    CHECK(fake_count("ble_adv_data") > 10 && fake_count("z154_tx") > 20 && fake_count("wifi_tx") > 40);
    {
        // no second of the clock holds more than one kind of transmission
        int kinds[16] = { 0 };
        for (int i = 0; i < fake_n_events; i++) {
            const fake_event_t *e = &fake_events[i];
            const int bit = !strcmp(e->what, "ble_adv_data") ? 1 : !strcmp(e->what, "z154_tx") ? 2 : !strcmp(e->what, "wifi_tx") ? 4 : 0;
            if (bit) kinds[(e->us / 1000000) % 16] |= bit;
        }
        int seen = 0;
        for (int s = 0; s < 16; s++) { CHECK(kinds[s] == 0 || kinds[s] == 1 || kinds[s] == 2 || kinds[s] == 4); seen |= kinds[s]; }
        CHECK(seen == 7);
    }
    CHECK(strstr(cmd("STATUS?"), "\"cycle\":true"));
    // Wi-Fi frames are the 36 bytes xw_proto builds, on channels 1, 6, 11 in turn, at 1 Mbit/s (802.11b) by default
    {
        const fake_event_t *e = nth("wifi_tx", 0);
        CHECK(e->len == XW_WIFI_FRAME_LEN && e->data[24] == 'X' && e->data[25] == 'W' && e->data[10] == 0x02 && e->data[11] == 0x58);
        CHECK(e->data[35] == e->channel);
        int seen = 0; for (int k = 0; k < 6; k++) { const int ch = nth("wifi_tx", k)->channel; CHECK(ch == 1 || ch == 6 || ch == 11); seen |= ch == 1 ? 1 : ch == 6 ? 2 : 4; }
        CHECK(seen == 7);
        const fake_event_t *r = nth("wifi_rate", 0);
        CHECK(r && r->data[0] == WIFI_PHY_MODE_11B && r->data[1] == WIFI_PHY_RATE_1M_L);
    }
    CHECK(starts(cmd("CYCLE OFF"), "OK"));

    // ---- Wi-Fi rate: set only while Wi-Fi is stopped (the fake refuses otherwise, as the real call does) ----
    CHECK(starts(cmd("BLE OFF"), "OK")); CHECK(starts(cmd("Z154 OFF"), "OK"));
    CHECK(starts(cmd("WIFIRATE 24"), "OK"));
    fake_reset_journal(); run_ms(500);
    CHECK(fake_count("wifi_tx") > 10 && wifi.failed == 0);
    CHECK(nth("wifi_rate", 0)->data[0] == WIFI_PHY_MODE_11G && nth("wifi_rate", 0)->data[1] == WIFI_PHY_RATE_24M);
    // every rate in turn, and 5 GHz channels: 1 Mbit/s is never used at 5 GHz, and a radar channel is refused
    CHECK(starts(cmd("WIFI5CH 36,52,149"), "OK"));
    CHECK(strstr(cmd("STATUS?"), "\"channels5\":[36,0,149,0]"));          // 52 needs radar detection: dropped
    CHECK(starts(cmd("WIFIRATE CYCLE"), "OK"));
    CHECK(starts(cmd("CYCLE ON 5"), "OK"));                       // dwell also paces the rate changes
    fake_reset_journal(); run_ms(8000);
    {
        int modes = 0;
        for (int k = 0; nth("wifi_rate", k); k++) {
            const fake_event_t *r = nth("wifi_rate", k);
            modes |= 1 << r->data[0];
            if (r->data[0] == WIFI_PHY_MODE_11A) CHECK(r->data[1] != WIFI_PHY_RATE_1M_L);
        }
        CHECK(modes == 7);                                       // 802.11b, g and a were all configured
        for (int k = 0; nth("wifi_tx", k); k++) { const int ch = nth("wifi_tx", k)->channel; CHECK(ch == 1 || ch == 6 || ch == 11 || ch == 36 || ch == 149); }
        CHECK(wifi.failed == 0);
    }
    CHECK(starts(cmd("CYCLE OFF"), "OK")); CHECK(starts(cmd("WIFI OFF"), "OK"));
    fake_reset_journal(); run_ms(300);
    CHECK(fake_count("wifi_tx") == 0);

    // ---- settings: clamped, saved, and back after a restart ----
    CHECK(starts(cmd("BLE ON 250"), "OK")); CHECK(starts(cmd("Z154 ON 40"), "OK"));
    CHECK(starts(cmd("Z154CH 11,26"), "OK")); CHECK(starts(cmd("ID 4660"), "OK")); CHECK(starts(cmd("COUNTRY US"), "OK"));
    CHECK(starts(cmd("POWER 99"), "OK")); CHECK(cfg.power_dbm == 20);
    CHECK(starts(cmd("POWER -8"), "OK")); CHECK(nth("z154_power", fake_count("z154_power") - 1)->channel == -8);
    CHECK(starts(cmd("AUTOSTART OFF"), "OK"));
    CHECK(!strcmp(cmd("SAVE"), "OK SAVE"));
    CHECK(starts(cmd("BLE MAYBE"), "ERR args")); CHECK(starts(cmd("FROBNICATE"), "ERR unknown"));
    CHECK(starts(cmd("ID 7"), "OK"));                             // changed but not saved
    {
        const xw_config_t saved = cfg;
        fake_out_len = 0; ble = z154 = wifi = (radio_t){ 0 };     // a restart: RAM is gone, flash is not
        ble_advertising = false;
        app_main();
        CHECK(strstr(fake_out, "settings=stored") && strstr(fake_out, " 4660 "));
        CHECK(cfg.id == 4660 && cfg.power_dbm == -8 && cfg.ble_interval_ms == 250 && cfg.z154_interval_ms == 40 && cfg.z154_channels == saved.z154_channels);
        CHECK(cfg.country[0] == 'U' && cfg.country[1] == 'S');
        CHECK(!running);                                         // wait-for-command start: silent until START
        fake_reset_journal(); run_ms(1000);
        CHECK(fake_count("ble_adv_data") == 0 && fake_count("z154_tx") == 0);
        cmd("START"); fake_reset_journal(); run_ms(1000);
        CHECK(fake_count("ble_adv_data") == 4);                   // 250 ms
        for (int k = 0; nth("z154_tx", k); k++) CHECK(nth("z154_tx", k)->channel == 11 || nth("z154_tx", k)->channel == 26);
    }

    // ---- a radio that refuses: counted as failed, not as sent, and the schedule carries on ----
    {
        const uint32_t sent = z154.sent;
        fake_z154_tx_err = 3; fake_reset_journal(); run_ms(400); fake_z154_tx_err = 0;
        CHECK(z154.sent == sent && z154.failed >= 9 && z154.last_err == 3);
        run_ms(200); CHECK(z154.sent > sent);
        CHECK(strstr(cmd("STATUS?"), "\"err\":3"));
    }

    // ---- DEFAULTS, and RESET restarts ----
    CHECK(starts(cmd("DEFAULTS"), "OK")); CHECK(cfg.id == 1 && (cfg.flags & XW_FLAG_AUTOSTART));
    fake_out_len = 0;
    snprintf(fake_out, 8, "x");
    static char reset[] = "RESET";
    const int how = setjmp(fake_back);
    if (!how) handle_line(reset);
    CHECK(how == 3 && strstr(fake_out, "OK RESET"));

    printf("sigsrc host test ok: %d checks\n", checks);
    return 0;
}
