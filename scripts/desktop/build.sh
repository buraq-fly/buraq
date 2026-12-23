#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
# Builds the desktop app for one target, the way releases are built:
#   scripts/desktop/build.sh <target> <bundles> <out-dir>
# <target> is a Rust target such as x86_64-unknown-linux-gnu, or universal-apple-darwin.
# <bundles> is what `tauri build --bundles` takes, such as deb,rpm,appimage or nsis or app,dmg,
# or none for the program alone.
#
# The program itself is reproducible: the same source, toolchain and settings give the same
# bytes in any folder. It is copied to <out-dir>, where CI compares two builds. The installers
# around it are not compared, since packaging adds its own timestamps.
#
# Needs BURAQ_DEFAULT_SERVER, BURAQ_RELEASE_KEY, VITE_APP_URL and BURAQ_HOMEPAGE, as in
# .github/release.env, and `npm ci` already run in app/ and desktop/.
set -euo pipefail
usage="usage: scripts/desktop/build.sh <target> <bundles> <out-dir>"
target=${1:?$usage}
bundles=${2:?$usage}
out=${3:?$usage}
: "${BURAQ_DEFAULT_SERVER:?set BURAQ_DEFAULT_SERVER}" "${BURAQ_RELEASE_KEY:?set BURAQ_RELEASE_KEY}"
: "${VITE_APP_URL:?set VITE_APP_URL}" "${BURAQ_HOMEPAGE:?set BURAQ_HOMEPAGE}"
VITE_MARKETING_URL=$BURAQ_HOMEPAGE
export BURAQ_DEFAULT_SERVER BURAQ_RELEASE_KEY VITE_APP_URL VITE_MARKETING_URL
# The window names the app's version to the service, as the native side does.
VITE_BURAQ_VERSION=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$(dirname "$0")/../../desktop/Cargo.toml" | head -n1)
export VITE_BURAQ_VERSION
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$(dirname "$0")/../.."

src=$(pwd)
home=${CARGO_HOME:-$HOME/.cargo}
rust_src="$(rustc --print sysroot)/lib/rustlib/src/rust"
rust_commit=$(rustc -vV | sed -n 's/^commit-hash: //p')
if command -v cygpath >/dev/null 2>&1; then
  src=$(cygpath -w "$src")
  home=$(cygpath -w "$home")
  rust_src=$(cygpath -w "$rust_src")
fi
# Paths are rewritten so the folder the source sits in leaves no trace in the program, and a local
# copy of Rust's own sources is named /rustc/<commit>, as it is where that copy is missing.
RUSTFLAGS="--remap-path-prefix=$src=/buraq --remap-path-prefix=$home=/cargo --remap-path-prefix=$rust_src=/rustc/$rust_commit"
case $target in
  # /Brepro leaves the link time out of the .exe.
  *-windows-msvc) RUSTFLAGS="$RUSTFLAGS -C link-arg=/Brepro" ;;
  # The linker hashes object paths into the program's UUID before stripping, so the folder is cut.
  *-linux-gnu)
    # No symbols, like the command line and Android builds. Set here, because the web app's
    # WebAssembly is built with the release profile too. Windows keeps them in a separate file, and
    # on macOS stripping could break the linker's signature, which the app relies on.
    export CARGO_PROFILE_RELEASE_STRIP=true
    ;;
  universal-apple-darwin)
    export MACOSX_DEPLOYMENT_TARGET=11.0 ZERO_AR_DATE=1
    RUSTFLAGS="$RUSTFLAGS -C link-arg=-Wl,-oso_prefix,$src/"
    ;;
esac
export RUSTFLAGS

if [ "$bundles" = none ]; then packaging=(--no-bundle); else packaging=(--bundles "$bundles"); fi
(cd desktop && npx tauri build --ci --target "$target" "${packaging[@]}" \
  --config "{\"bundle\":{\"homepage\":\"$BURAQ_HOMEPAGE\"}}")

program=buraq-desktop
case $target in *-windows-msvc) program=buraq-desktop.exe ;; esac
cp "target/$target/release/$program" "$out/$program"
if command -v sha256sum >/dev/null 2>&1; then sha256sum "$out/$program"; else shasum -a 256 "$out/$program"; fi
