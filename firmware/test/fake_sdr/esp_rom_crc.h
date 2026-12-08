// Stand-in header for the PC test of the sdr-xw patch (firmware/test/sdrxw_host.c).
#pragma once
#include <stdint.h>
uint32_t esp_rom_crc32_le(uint32_t crc, const uint8_t *buf, uint32_t len);
