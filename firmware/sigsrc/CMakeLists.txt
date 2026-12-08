# SPDX-License-Identifier: GPL-3.0-only
# espsdr-web signal source. Build with the ESP-IDF commit named in
# firmware/index.json for this image:
#   idf.py -B build-esp32c5 -DIDF_TARGET=esp32c5 -DSDKCONFIG=build-esp32c5/sdkconfig build
cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(espsdr_sigsrc)
