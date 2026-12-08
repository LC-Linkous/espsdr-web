# SPDX-License-Identifier: GPL-3.0-only
set(reqs bt esp_wifi esp_event esp_netif nvs_flash esp_partition esp_timer esp_driver_usb_serial_jtag esp_coex)
# The 802.15.4 driver exists only for chips that have that radio.
if(IDF_TARGET STREQUAL "esp32c5" OR IDF_TARGET STREQUAL "esp32c6" OR IDF_TARGET STREQUAL "esp32h2")
    list(APPEND reqs ieee802154)
endif()

idf_component_register(SRCS "main.c" "xw_proto.c"
                       INCLUDE_DIRS "."
                       PRIV_REQUIRES ${reqs})

if(DEFINED ENV{XW_BUILD_REV})
    target_compile_definitions(${COMPONENT_LIB} PRIVATE XW_BUILD_REV="$ENV{XW_BUILD_REV}")
endif()
