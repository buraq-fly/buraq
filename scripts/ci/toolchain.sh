#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
# Installs the pinned Rust toolchain for a release target, and rustup itself where the machine
# has none (Windows on Arm):
#   scripts/ci/toolchain.sh <target>
set -euo pipefail
target=${1:?usage: scripts/ci/toolchain.sh <target>}
toolchain=1.95.0
if ! command -v rustup >/dev/null 2>&1; then
  case "$(uname -s)-$(uname -m)" in
    MINGW*-aarch64 | MINGW*-arm64 | MSYS*-aarch64 | MSYS*-arm64) host=aarch64-pc-windows-msvc ;;
    MINGW* | MSYS*) host=x86_64-pc-windows-msvc ;;
    *) host= ;;
  esac
  if [ -n "$host" ]; then
    curl -fsSL --retry 3 -o rustup-init.exe "https://static.rust-lang.org/rustup/dist/$host/rustup-init.exe"
    ./rustup-init.exe -y --profile minimal --default-toolchain none
    rm rustup-init.exe
    bin=$(cygpath -w "$HOME/.cargo/bin")
  else
    curl -fsSL --retry 3 https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none
    bin=$HOME/.cargo/bin
  fi
  export PATH="$HOME/.cargo/bin:$PATH"
  [ -z "${GITHUB_PATH:-}" ] || echo "$bin" >> "$GITHUB_PATH"
fi
case $target in
  universal-apple-darwin) targets=aarch64-apple-darwin,x86_64-apple-darwin ;;
  *) targets=$target ;;
esac
rustup toolchain install "$toolchain" --profile minimal --target "$targets"
rustup default "$toolchain"
