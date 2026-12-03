#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
# Builds the CLI exactly the way releases are built, so the same commit gives the same bytes.
#   scripts/cli/build.sh <target> <out-dir>
# Targets: x86_64-unknown-linux-musl, aarch64-unknown-linux-musl (on a machine of that
# architecture, with Docker), x86_64-pc-windows-msvc, aarch64-pc-windows-msvc, universal-apple-darwin.
#
# What goes in: this source, Cargo.lock, the toolchain below, and two settings baked into the
# program, BURAQ_DEFAULT_SERVER and BURAQ_RELEASE_KEY. Paths are rewritten and timestamps left
# out, so the folder you build in does not matter.
set -euo pipefail
target=${1:?usage: scripts/cli/build.sh <target> <out-dir>}
out=${2:?usage: scripts/cli/build.sh <target> <out-dir>}
: "${BURAQ_DEFAULT_SERVER:?set BURAQ_DEFAULT_SERVER to the API the build talks to}"
: "${BURAQ_RELEASE_KEY:?set BURAQ_RELEASE_KEY to the release key}"
export BURAQ_DEFAULT_SERVER BURAQ_RELEASE_KEY
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$(dirname "$0")/../.."

# Linux builds run in this image, pinned by digest: Rust 1.95.0, musl and the C compiler ring needs.
image=rust:1.95.0-alpine3.23@sha256:606fd313a0f49743ee2a7bd49a0914bab7deedb12791f3a846a34a4711db7ed2
toolchain=1.95.0

native() { # native TARGET [EXTRA_RUSTFLAGS]
  local src home rust_src rust_commit
  src=$(pwd)
  home=${CARGO_HOME:-$HOME/.cargo}
  # A local copy of Rust's own sources would be named in place of /rustc/<commit>.
  rust_src="$(rustc "+$toolchain" --print sysroot)/lib/rustlib/src/rust"
  rust_commit=$(rustc "+$toolchain" -vV | sed -n 's/^commit-hash: //p')
  if command -v cygpath >/dev/null 2>&1; then
    # Windows paths, as the compiler sees them.
    src=$(cygpath -w "$src")
    home=$(cygpath -w "$home")
    rust_src=$(cygpath -w "$rust_src")
  fi
  RUSTFLAGS="--remap-path-prefix=$src=/buraq --remap-path-prefix=$home=/cargo --remap-path-prefix=$rust_src=/rustc/$rust_commit ${2:-}" \
    cargo "+$toolchain" build --locked --profile dist -p buraq-cli --target "$1"
}

case $target in
  *-unknown-linux-musl)
    cache=${BURAQ_CARGO_CACHE:-$HOME/.cache/buraq-build-cargo}
    mkdir -p "$cache"
    docker run --rm --user "$(id -u):$(id -g)" \
      -v "$PWD:/src" -v "$cache:/cargo" -w /src \
      -e CARGO_HOME=/cargo -e CARGO_TARGET_DIR=/src/target/dist-linux \
      -e BURAQ_DEFAULT_SERVER -e BURAQ_RELEASE_KEY \
      -e RUSTFLAGS="--remap-path-prefix=/src=/buraq --remap-path-prefix=/cargo=/cargo" \
      "$image" sh -c "
        host=\$(rustc -vV | sed -n 's/^host: //p')
        [ \"\$host\" = '$target' ] || { echo 'Build $target on a machine of that architecture.' >&2; exit 1; }
        cargo build --locked --profile dist -p buraq-cli --target '$target'"
    cp "target/dist-linux/$target/dist/buraq" "$out/buraq"
    ;;
  x86_64-pc-windows-msvc | aarch64-pc-windows-msvc)
    # The C runtime goes inside the .exe, and /Brepro leaves the link time out of it.
    native "$target" "-C target-feature=+crt-static -C link-arg=/Brepro"
    cp "target/$target/dist/buraq.exe" "$out/buraq.exe"
    ;;
  universal-apple-darwin)
    # The linker hashes the paths of the objects it links into the program's UUID before they
    # are stripped, so the folder the source sits in is cut from them.
    export MACOSX_DEPLOYMENT_TARGET=11.0 ZERO_AR_DATE=1
    oso="-C link-arg=-Wl,-oso_prefix,$(pwd)/"
    native aarch64-apple-darwin "$oso"
    native x86_64-apple-darwin "$oso"
    lipo -create -output "$out/buraq" \
      target/aarch64-apple-darwin/dist/buraq target/x86_64-apple-darwin/dist/buraq
    # Ad hoc: no paid Apple identity, but Apple silicon needs a signature to run anything.
    # An ad hoc signature has no timestamp, so it is the same every time.
    codesign --force --sign - --identifier buraq "$out/buraq"
    ;;
  *)
    echo "Unknown target $target." >&2
    exit 2
    ;;
esac
if command -v sha256sum >/dev/null 2>&1; then sha256sum "$out"/buraq*; else shasum -a 256 "$out"/buraq*; fi
