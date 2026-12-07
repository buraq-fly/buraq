#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#
# Builds the web app exactly as it is served: every file the server hands a browser, packed into
# <out-dir>/buraq-web.tar.gz. The same commit gives the same bytes, wherever it is built.
#   scripts/web/build.sh <out-dir>
# Settings come from .github/release.env. Builds of your own can set the WEB_ values and
# VITE_APP_URL in the environment instead.
set -euo pipefail

out=${1:?usage: scripts/web/build.sh <out-dir>}
mkdir -p "$out"
out=$(cd "$out" && pwd)
cd "$(dirname "$0")/../.."

while IFS='=' read -r name value; do
  case $name in VITE_APP_URL | WEB_* | ANDROID_ASSETLINKS_SHA256) [ -n "${!name+x}" ] || export "$name=$value" ;; esac
done < <(grep -E '^[A-Z0-9_]+=' .github/release.env)

src=$(pwd)
home=${CARGO_HOME:-$HOME/.cargo}
# The folder the source sits in leaves no trace in the encryption module, and neither does a local
# copy of Rust's own sources, which the compiler would otherwise name in place of /rustc/<commit>.
rust_src="$(rustc --print sysroot)/lib/rustlib/src/rust"
rust_commit=$(rustc -vV | sed -n 's/^commit-hash: //p')
export RUSTFLAGS="--remap-path-prefix=$src=/buraq --remap-path-prefix=$home=/cargo --remap-path-prefix=$rust_src=/rustc/$rust_commit"
export VITE_RECEIVE_URL=$WEB_RECEIVE_URL VITE_API_BASE=$WEB_API_BASE \
  VITE_MARKETING_URL=$WEB_MARKETING_URL VITE_TURNSTILE_SITE_KEY=$WEB_TURNSTILE_SITE_KEY \
  VITE_STAGE=$WEB_STAGE

version=$(node -p "require('./app/package.json').version")
# The app names its version to the service, which asks an outdated tab to refresh.
export VITE_BURAQ_VERSION=$version
commit=$(git rev-parse HEAD)

npm ci --prefix app --no-audit --no-fund
npm run build --prefix app
node scripts/web/finish.mjs app/dist "$version" "$commit"

# A tarball that depends only on the files: sorted names, no times, no owners, and the same
# permissions whatever the builder's umask.
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode=u=rwX,go=rX --format=gnu \
  -C app/dist -cf - . | gzip -n -9 > "$out/buraq-web.tar.gz"
sha256sum "$out/buraq-web.tar.gz"
