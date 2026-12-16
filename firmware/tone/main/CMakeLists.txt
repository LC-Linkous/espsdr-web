# SPDX-License-Identifier: GPL-3.0-only
idf_component_register(SRCS "main.c"
                       INCLUDE_DIRS "."
                       PRIV_REQUIRES esp_phy bt nvs_flash esp_timer esp_driver_usb_serial_jtag)

if(DEFINED ENV{XW_BUILD_REV})
    target_compile_definitions(${COMPONENT_LIB} PRIVATE XW_BUILD_REV="$ENV{XW_BUILD_REV}")
endif()
