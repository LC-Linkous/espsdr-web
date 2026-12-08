# Measured limits

What the hardware was measured to do, as opposed to what a datasheet says.
Every number here comes from a file in `hardware-log/`. Keep this for
decisions that depend on a limit, such as moving to a custom board.

Last updated 7 December 2026, from the self-test runs of 6 and 7 December
(stock ESP-SDR `3ab3b65`, Edge 158 on Windows, native USB Serial/JTAG).

## The USB link is the ceiling on capture rate

| | ESP32-C3 | ESP32-S3 | ESP32-C5 |
|---|---|---|---|
| Captures per second, 8-bit (32,760 bytes each) | 17.9 to 18.4 | 18.6 to 20.7 | 17.7 to 19.1 |
| Captures per second, 10-bit (40,950 bytes each) | 14.9 to 15.0 | 14.9 to 16.6 | 14.6 to 15.5 |
| Time reading one 8-bit capture off the link | 44 ms | 43 to 46 ms | 45 ms |
| Time the board spends capturing and answering | 7.5 to 8.6 ms | 3.8 to 5.5 ms | 4.3 to 8.1 ms |
| Page DSP per capture | about 4 ms | 1 to 4 ms | 2 to 4 ms |
| Through the page's own loop, drawing | 18.4 /s | 19.4 to 19.8 /s | 15.1 to 18.2 /s |

- **Throughput is about 730 kB/s on all three chips** (32,760 bytes in about
  45 ms), whatever the sample rate. That is the full-speed USB Serial/JTAG
  port, not the chip.
- Roughly 80 % of every capture cycle is transfer. A faster chip does not
  help; fewer bytes per capture, or a high-speed USB or Ethernet path, does.
- Gap-free I/Q over this link is limited to about 365 kS/s at 8 bits.

## How much of the air a burst receiver sees

| Capture rate | Length of one capture (16,380 samples) | Share of time listening at 20 captures/s |
|---|---|---|
| 80 MS/s | 0.20 ms | 0.4 % |
| 40 MS/s | 0.41 ms | 0.8 % |
| 20 MS/s (C5) | 0.82 ms | 1.6 % |
| 16 MS/s (C3, S3) | 1.02 ms | 2.0 % |
| 4 MS/s (C5) | 4.10 ms | 8.2 % |

- A frame longer than one capture can be recognised but never checked: a
  1 Mbit/s Wi-Fi beacon (2 to 4 ms) does not fit at 16 MS/s.
- On a busy 5 GHz channel, 23 of 50 captures held any signal.

## What the decoders were seen to do on real air

| Decoder | Confirmed on | Result |
|---|---|---|
| Wi-Fi OFDM headers | ESP32-C5, 5 GHz | 416 frame headers in 20 s on channel 44, each matching its measured airtime |
| BLE advertising | ESP32-C3, ESP32-S3, ESP32-C5 | 38, 54 and 58 packets with a good CRC-24 in 10 s, from 31, 33 and 39 addresses (the C5 at 8 MS/s, a 2.05 ms capture). About half of what is found passes; a fifth to a quarter runs past the 1.02 ms capture |
| Wi-Fi 802.11b | ESP32-S3 | ACK, RTS and CTS frames with a good FCS. Beacons are found but never fit in one capture |
| 802.15.4 | none yet | Nothing was on the air in any run |

## Levels

- With hardware AGC on, frames arrive at about -10 dBFS regardless of how
  strong they were on the air. The firmware does not report the gain it
  used, so levels cannot be compared between captures.

## Control path

| | ESP32-C3 | ESP32-S3 | ESP32-C5 |
|---|---|---|---|
| A text command and its reply | about 155 ms | about 160 ms | about 160 ms |
| Interrupt: resynchronised after | 24 ms | 39 to 41 ms | 12 ms |
| Reset: board answering again after | 1.6 s | 1.6 to 1.7 s | 1.7 s (2.9 s once) |
| Port survives a reset | yes | yes | yes |

## Reception range

| Chip | Measured to receive |
|---|---|
| ESP32-C3, ESP32-S3 | 1850 to 2750 MHz. Nothing at 5 GHz: captures succeed and hold noise. |
| ESP32-C5 | 2200 to 2650 MHz and 5180 to 5805 MHz. Frames were decoded on channel 161 (5805 MHz) on 7 December. Channel 165 (5825 MHz) shows signal but no confirmed frame. |
