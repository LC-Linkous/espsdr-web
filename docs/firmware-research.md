# Firmware research notes

Written 2026-12-08 from reading ESP-IDF at the pinned commit (`25fe69f`) and
ESP-SDR at the pin (`3ab3b65`), and from the self-test logs in
`hardware-log/`. Nothing here has been tried on a board unless it says
"measured".

Four questions from the firmware plan: a test tone, triggered capture,
on-chip decimation, and gain calibration.

## 1. Test tone: possible with published functions. Built.

ESP-IDF publishes RF test functions in `esp_phy_cert_test.h`, with an example
(`examples/phy/cert_test`) that lists the ESP32-C3, C5 and S3 as supported.
They include exactly what is needed:

| Function | Gives |
|---|---|
| `esp_phy_wifi_tx_tone(start, channel, backoff)` | a carrier at a Wi-Fi channel centre, channels 1 to 14, attenuation in 0.25 dB |
| `esp_phy_bt_tx_tone(start, channel, power)` | a carrier at 2402 + 2 x channel MHz, channels 0 to 39, attenuation in 0.25 dB |
| `esp_phy_wifi_tx(...)` | Wi-Fi test packets at any rate from 1 Mbit/s to 802.11ax, continuously |
| `esp_phy_ble_tx(...)` | BLE test packets |

No private calls are needed. The functions need `CONFIG_ESP_PHY_ENABLE_CERT_TEST`,
which links Espressif's RF test library, and they take over the radio: the
example runs no Wi-Fi or Bluetooth stack beside them. So the tone is its own
image (`firmware/tone/`), not a mode of the signal source.

What stays unknown until measured:

- **Absolute power.** The example prints the Wi-Fi carrier as "20 minus
  attenuation", so nominally 20 dBm at full power. Not measured here.
- **5 GHz.** The functions document channels 1 to 14 only. The tone is
  2.4 GHz only for now, on the C5 too.
- **Whether the two tone functions agree in power.**

A side benefit: `esp_phy_wifi_tx` is a second way to put Wi-Fi on the air if
raw frame transmit in the signal source does not work (test plan step F). Its
packets have Espressif's contents, not ours, so it serves the constellation
view, not a byte-for-byte decoder check.

## 2. Triggered capture: gate on the board instead. Recommended next.

### What the hardware offers

A capture is one snapshot: the firmware arms the chip's ADC dump, the chip
writes 16,380 samples into a fixed 64 KiB memory bank, and a "done" bit
comes up. On the C3 and S3 that is a handful of writes to one control
register; on the C5 it is a call into Espressif's test library named
`adctrig`. The name and a comment in upstream ("pulses the software
trigger") say the hardware has trigger inputs. None of them is documented,
upstream uses only the software trigger, and finding the others would mean
guessing at register bits. I do not recommend that.

### What costs the time today (measured)

From the last logged self-tests, 8-bit captures:

| Chip | Rate | Capture itself | Board answers after | USB transfer | Listening share now |
|---|---|---|---|---|---|
| C5 | 4 MS/s | 4.1 ms | 7.8 ms | 43.7 ms | 8 % |
| C5 | 8 MS/s | 2.1 ms | 5.7 ms | 43.8 ms | 4 % |
| S3 | 16 MS/s | 1.0 ms | 5.0 ms | 43.9 ms | 2 % |
| C3 | 16 MS/s | 1.0 ms | 8.1 ms | 42.5 ms | 2 % |

The radio is idle for the 43 ms it takes to send each capture to the
computer. Many captures hold nothing: even on a busy 5 GHz channel only 23 of 50
held any signal.

### The proposal: send only captures that hold something

Let the board capture again and again without sending, look at each capture
itself, and send the first one that passes a test. Then the 43 ms is spent
only on captures worth having.

- **Where**: the same shared code the capture-details patch touches. All
  three receivers hand their samples to one function, so one small patch
  covers them. A new command, off unless used, in the `XW_` namespace.
- **The test on the board**: the largest sample magnitude in the capture
  against a threshold the page sets. An optional stricter form: quiet at the
  start and loud later, which means a packet *began* inside the capture.
- **Ends**: on a hit (the capture is sent as usual, with its board time and
  gain), on a time limit, or on any byte from the computer.
- **Expected gain**: the "board answers after" column is an upper bound on
  one silent attempt, because it includes packing and the reply. So the
  listening share while waiting would be at least 53 % on the C5 at 4 MS/s,
  36 % at 8 MS/s, 21 % on the S3 and 13 % on the C3, against 2 to 8 % now.
  These are bounds from measurements of today's firmware, not measurements
  of the new mode.
- **What it changes for the test plan**: the signal source's default pattern
  would become visible to an SDR receiver without the dense pattern, and a
  bare BLE advertiser would be caught several times a second instead of once
  in a few seconds.
- **Risks**: the threshold must sit above the noise at the current gain, so
  with automatic gain it needs the gain report from the capture-details
  patch; a strong continuous signal passes every time and gains nothing; the
  C3's single core cannot answer commands while it loops, so the loop must
  poll the serial port between attempts.

This is the version of "triggered capture" I recommend building: about as
large as the capture-details patch, testable on a PC the same way, and it
depends on that patch being confirmed on hardware first (test plan step B).

## 3. On-chip decimation: three different answers

**Longer captures at a lower rate.** One capture is always 16,380 samples,
so the only way to a longer window is a slower sample clock in hardware. The
C5 already offers 4, 8, 10, 20, 40 and 80 MS/s (4.1 ms at the slowest). The
C3 and S3 offer 80, 40 and 16 MS/s through two bits of the control register:
one halves the clock, one divides it by five. Whether setting both gives
8 MS/s is not known. It is a cheap experiment, because the board reports how
long each capture took: 2.05 ms instead of 1.02 ms would settle it, and the
test tone would confirm the frequency scale. It needs one extra rate code in
the patch, marked experimental. Worth trying after the tone works, because
8 MS/s on the C3 and S3 would double their window, so longer 1 Mbit/s Wi-Fi
frames would fit.

**Filtering and thinning samples on the board** to send fewer bytes does not
lengthen the window (the memory bank holds raw samples) and saves little:
the transfer is 43 ms either way unless the capture is also shortened. Not
worth building.

**Continuous narrowband I/Q on the S3 already exists upstream.** ESP-SDR has
an `IQS` command on the S3 only: the chip runs its capture as a gapless ring
at 16 MS/s, filters and decimates on its second core, and streams 15.6 to
250 kS/s without gaps (upstream's measurement: 8-bit at 250 kS/s holds for
60 s). Each frame carries the gain index. The USB link caps any continuous
stream at about 365 kS/s of 8-bit I/Q, so this can never carry BLE (1 MHz)
or 802.15.4 (2 MHz); those stay burst work. It is the right tool for
anything narrow and steady, which includes measuring the test tone. The
page does not support `IQS` yet; that is page work, no firmware needed.

## 4. Gain calibration: what the pieces now allow

With the test tone and the capture-details build, the receiver's gain table
can be measured in relative dB on each chip:

1. Tone board about a metre away, a carrier 1 MHz off the receiver's tuning
   (off the DC spike), attenuation chosen so the middle of the gain range
   reads around -20 dBFS.
2. Receiver on manual gain. For each gain index: a few captures, the tone's
   level in dBFS from the spectrum peak, and the gain index the board
   reports, which confirms the setting took effect.
3. Level against index gives dB per step, where the table is not monotonic,
   and where the receiver clips or sinks into its noise.
4. Repeat with the tone 10 dB and 20 dB lower to stitch the range together,
   using the tone's own attenuation steps as the ruler.

The result is a table per chip (index to relative dB), stored as data in the
repository and applied by the page, so levels taken at different gains
become comparable and the automatic-gain value turns into "dB of gain"
instead of a bare index. It does not give dBm: that needs a source of known
absolute power, which the tone is not until someone measures it with an
instrument. The sniffer's RSSI in dBm, taken on the same signal source
packets, is the cross-check available without one.

This needs a page routine (a calibration run in the Diagnostics tab) and no
further firmware. It depends on test plan step B (is the reported gain index
real on each chip) and on the tone image working.

## Suggested order

1. Bench steps A to E of the test plan, plus the tone image: does it build,
   does a carrier appear where it should.
2. Gain calibration routine in the page (needs 1).
3. Gated capture in the receiver patch (needs step B).
4. The 8 MS/s experiment on the C3 and S3 (needs the tone).
5. `IQS` support in the page for the S3.
