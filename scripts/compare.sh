#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
# Checks that two builds of the same program are the same, byte for byte:
#   scripts/compare.sh <first> <second>
set -euo pipefail
first=${1:?usage: scripts/compare.sh <first> <second>}
second=${2:?usage: scripts/compare.sh <first> <second>}
digest() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
a=$(digest "$first")
b=$(digest "$second")
echo "first build   $a"
echo "second build  $b"
if [ "$a" != "$b" ]; then
  echo "::error::The two builds differ, so this build is not reproducible."
  cmp -l "$first" "$second" | head -20 || true
  exit 1
fi
echo "Reproducible: both builds are byte for byte the same."
