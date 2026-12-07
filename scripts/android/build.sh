#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#
# Reproducibly builds the Android release APK (unsigned, normalized, zipaligned) into
# <out-dir>/buraq-android-arm64-v8a-unsigned.apk so two independent machines produce identical
# bytes before the publish job signs it with the release keystore.
#   scripts/android/build.sh <out-dir>
set -euo pipefail

out=${1:?usage: scripts/android/build.sh <out-dir>}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$(dirname "$0")/../.."

while IFS='=' read -r name value; do
  case $name in BURAQ_* | VITE_APP_URL | WEB_* | ANDROID_*)
    [ -n "${!name+x}" ] || export "$name=$value"
    ;;
  esac
done < <(grep -E '^[A-Z_]+=' .github/release.env)

src=$(pwd)
home=${CARGO_HOME:-$HOME/.cargo}
rust_src="$(rustc --print sysroot)/lib/rustlib/src/rust"
rust_commit=$(rustc -vV | sed -n 's/^commit-hash: //p')
ndk_home="${ANDROID_NDK_HOME:?ANDROID_NDK_HOME must be set}"

# Strip absolute source, Cargo, rustc, and NDK paths; enforce 16 KB ELF page alignment (Android 15+).
export RUSTFLAGS="--remap-path-prefix=$src=/buraq --remap-path-prefix=$home=/cargo --remap-path-prefix=$rust_src=/rustc/$rust_commit -C link-arg=-Wl,-z,max-page-size=16384 -C link-arg=-Wl,--build-id=none"
export CFLAGS="-ffile-prefix-map=$src=/buraq -ffile-prefix-map=$home=/cargo -ffile-prefix-map=$ndk_home=/ndk"
export CARGO_INCREMENTAL=0

# Generate Kotlin UniFFI bindings from the host cdylib (preserves UNIFFI_META symbols).
cargo build --locked -p buraq-mobile
rm -rf android/app/src/main/generated android/app/src/main/jniLibs
cargo run --locked -p buraq-mobile --features bindgen --bin uniffi-bindgen -- generate \
  --library target/debug/libburaq_mobile.so \
  --language kotlin \
  --out-dir android/app/src/main/generated

# Build deterministic, stripped arm64-v8a native library.
cargo ndk -t arm64-v8a -p 29 -o android/app/src/main/jniLibs \
  build --locked --profile dist -p buraq-mobile

# Build unsigned release APK (never sign during the reproducible build step).
unset BURAQ_ANDROID_KEYSTORE ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD
(cd android && ./gradlew assembleRelease --no-daemon)

raw_apk="android/app/build/outputs/apk/release/app-release-unsigned.apk"
[ -f "$raw_apk" ] || { echo "Expected unsigned release APK at $raw_apk" >&2; exit 1; }

# Normalize ZIP entry order and timestamps to epoch 0 while preserving STORE/DEFLATE flags
# (critical for 16 KB aligned uncompressed .so and resources.arsc), then zipalign at 16 KB.
norm_apk="$out/norm.apk"
python3 - "$raw_apk" "$norm_apk" <<'PY'
import sys, zipfile

src_path, dst_path = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(src_path, "r") as zin, zipfile.ZipFile(dst_path, "w") as zout:
    for info in sorted(zin.infolist(), key=lambda i: i.filename):
        data = zin.read(info.filename)
        new_info = zipfile.ZipInfo(info.filename, date_time=(1980, 1, 1, 0, 0, 0))
        new_info.compress_type = info.compress_type
        new_info.external_attr = 0o644 << 16
        new_info.create_system = 3
        zout.writestr(new_info, data, compress_type=info.compress_type)
PY

zipalign="${ANDROID_HOME:?ANDROID_HOME must be set}/build-tools/35.0.1/zipalign"
final_apk="$out/buraq-android-arm64-v8a-unsigned.apk"
"$zipalign" -f -P 16 4 "$norm_apk" "$final_apk"
"$zipalign" -c -P 16 4 "$final_apk"
rm -f "$norm_apk"
sha256sum "$final_apk"
