#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
# Compile the firmware's real source for this PC against firmware/test/fake_idf
# and run it. Prints each program's serial transcript. Needs only a C compiler.
#   firmware/test/run.sh [output directory]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-${TMPDIR:-/tmp}/espsdr-fw-host}
mkdir -p "$out"
flags="-std=gnu17 -Wall -Wextra -Werror -Wno-unused-function -g -fsanitize=address,undefined -fno-sanitize-recover=all -I $here/fake_idf"
caps="-DSOC_IEEE802154_SUPPORTED=1 -DSOC_WIFI_SUPPORT_5G=1 -DCONFIG_ESP_COEX_SW_COEXIST_ENABLE=1"
${CC:-cc} $flags $caps -I "$here/../sigsrc/main" "$here/sigsrc_host.c" "$here/../sigsrc/main/xw_proto.c" "$here/fake_idf/fake_idf.c" -o "$out/sigsrc_host"
"$out/sigsrc_host"
${CC:-cc} $flags $caps -I "$here/../sigsrc/main" "$here/sniffer_host.c" "$here/../sigsrc/main/xw_proto.c" "$here/fake_idf/fake_idf.c" -o "$out/sniffer_host"
"$out/sniffer_host"
${CC:-cc} $flags "$here/tone_host.c" "$here/fake_idf/fake_idf.c" -o "$out/tone_host"
"$out/tone_host"
