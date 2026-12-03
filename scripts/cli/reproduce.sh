#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
# Rebuilds the published CLI from this source and checks that it is the same, byte for byte.
#   git checkout <the release's commit>      (the download page and `curl <api>/v1/downloads` name it)
#   scripts/cli/reproduce.sh
# On Linux it needs Docker and builds in the same pinned container as the release. On Windows
# and macOS it builds natively, so it matches only with the same compiler and linker versions.
set -euo pipefail
cd "$(dirname "$0")/../.."

api=${BURAQ_DEFAULT_SERVER:?set BURAQ_DEFAULT_SERVER to the release API origin}
key=${BURAQ_RELEASE_KEY:?set BURAQ_RELEASE_KEY to the public release verification key}
export BURAQ_DEFAULT_SERVER BURAQ_RELEASE_KEY
say() { printf '  %s\n' "$*"; }
fail() { printf '\n  %s\n\n' "$*" >&2; exit 1; }

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x86_64 target=x86_64-unknown-linux-musl program=buraq ;;
  Linux-aarch64) platform=linux-aarch64 target=aarch64-unknown-linux-musl program=buraq ;;
  Darwin-*) platform=macos-universal target=universal-apple-darwin program=buraq ;;
  MINGW*-x86_64 | MSYS*-x86_64) platform=windows-x86_64 target=x86_64-pc-windows-msvc program=buraq.exe ;;
  MINGW*-aarch64 | MSYS*-aarch64 | MINGW*-arm64 | MSYS*-arm64) platform=windows-aarch64 target=aarch64-pc-windows-msvc program=buraq.exe ;;
  *) fail "There is no release build for this computer." ;;
esac

manifest=$(curl -fsSL "$api/v1/downloads") || fail "Could not reach $api."
version=$(jq -er .cli.version <<<"$manifest") || fail "Nothing is published yet."
commit=$(jq -r '.cli.commit // empty' <<<"$manifest")
file=$(jq -er --arg p "$platform" '.cli.assets[] | select(.platform == $p) | .file' <<<"$manifest") ||
  fail "Release $version has no $platform build."
if [ -n "$commit" ] && [ "$(git rev-parse HEAD)" != "$commit" ]; then
  fail "Release $version was built from $commit. Run: git checkout $commit"
fi
say "Rebuilding buraq $version for $platform"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL -o "$work/SHA256SUMS" "$api/v1/downloads/cli/SHA256SUMS"
curl -fsSL -o "$work/SHA256SUMS.sig" "$api/v1/downloads/cli/SHA256SUMS.sig"
curl -fsSL -o "$work/$file" "$api/v1/downloads/cli/$platform"
printf 'buraq namespaces="buraq-release" ssh-ed25519 %s\n' "$key" >"$work/allowed_signers"
ssh-keygen -q -Y verify -f "$work/allowed_signers" -I buraq -n buraq-release -s "$work/SHA256SUMS.sig" \
  <"$work/SHA256SUMS" >/dev/null || fail "The release list is not signed by the configured release key."
(cd "$work" && grep -F "  $file" SHA256SUMS | { sha256sum -c --quiet - 2>/dev/null || shasum -a 256 -c --quiet -; }) ||
  fail "The download does not match its signed checksum."
say "Published build: signature and checksum check out"

python=$(command -v python3 || command -v python)
"$python" scripts/cli/package.py --extract "$work/$file" "$work/published-$program"
scripts/cli/build.sh "$target" "$work/built" >/dev/null
digest() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
published=$(digest "$work/published-$program")
built=$(digest "$work/built/$program")
say "published  $published"
say "built      $built"
if [ "$published" = "$built" ]; then
  say "Same bytes. The published buraq $version is exactly what this source builds."
else
  fail "They differ. On Linux that is a real difference; elsewhere check the compiler and linker versions match the release's."
fi
