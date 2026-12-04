#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#
# Checks that a web app server serves exactly a signed release of this source, file for file.
#   scripts/web/verify.sh [address ...]
# With no address it checks the app and receiving addresses in .github/release.env, and that they
# serve both the release the service offers for download and the newest promoted web release on
# GitHub (independent of Buraq's hosting), so an older signed release put back in its place fails
# even if the service itself lies. With addresses, BURAQ_EXPECT_VERSION names the release they
# must serve.
# It reads the release a server says it serves, downloads that release from GitHub, checks its
# signature with the key in .github/release.env, then fetches every file of it, and the app's own
# routes, from the server and compares them. Needs curl, tar, ssh-keygen and sha256sum or shasum.
#
# If a mismatch is seen (for instance when a deploy is mid-switch between the API and the edge),
# it retries after a short pause so transient rollouts do not raise false alarms, while any real
# change or rollback still fails. Override with BURAQ_VERIFY_ATTEMPTS and BURAQ_VERIFY_RETRY_DELAY.
set -euo pipefail
cd "$(dirname "$0")/../.."

setting() { sed -n "s/^$1=//p" .github/release.env | head -n1; }
key=${BURAQ_RELEASE_KEY:-$(setting BURAQ_RELEASE_KEY)}
repo=${BURAQ_SOURCE_REPO:-buraq-fly/buraq}
forced_expect=${BURAQ_EXPECT_VERSION:-}
attempts=${BURAQ_VERIFY_ATTEMPTS:-3}
delay=${BURAQ_VERIFY_RETRY_DELAY:-30}
# A release version: three numbers, then optionally a dot-separated pre-release label.
semver='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$'
fetch() { curl -sS --proto '=https' --tlsv1.2 --retry 2 --max-time 60 "$@"; }
if command -v sha256sum >/dev/null; then hash() { sha256sum | cut -d' ' -f1; }; else hash() { shasum -a 256 | cut -d' ' -f1; }; fi

# Reads the newest non-draft, non-prerelease web version directly from GitHub, independent of the
# hosted API, so a compromised server cannot hide a rollback by lowering /v1/downloads too.
latest_github_web_version() {
  local page=1 json candidates newest asset
  local headers=(-H "Accept: application/vnd.github+json")
  if [ -n "${GH_TOKEN:-}" ]; then
    headers+=(-H "Authorization: Bearer $GH_TOKEN")
  fi
  # GitHub can list older releases first. Compare publication times across every page.
  : > "$work/web-releases"
  while true; do
    json=$(fetch -f "${headers[@]}" "https://api.github.com/repos/$repo/releases?per_page=100&page=$page") || return 1
    [[ $json =~ ^[[:space:]]*\[[[:space:]]*\][[:space:]]*$ ]] && break
    if command -v jq >/dev/null 2>&1; then
      candidates=$(jq -r '.[] | select(.draft == false and .prerelease == false and .published_at != null)
        | .published_at as $date | .assets[].name | select(startswith("buraq-web-") and endswith(".tar.gz"))
        | [$date, .] | @tsv' <<<"$json") || return 1
    else
      # GitHub pretty-prints its JSON. Collect the fields of each release before ranking it.
      candidates=$(awk -F'"' '
        /^  [{]/ { draft = pre = 1; date = asset = "" }
        /^    "draft": false/ { draft = 0 }
        /^    "prerelease": false/ { pre = 0 }
        /^    "published_at": "/ { date = $4 }
        /^        "name": "buraq-web-[^"]+\.tar\.gz"/ { asset = $4 }
        /^  [}]/ && !draft && !pre && date && asset { print date "\t" asset }
      ' <<<"$json") || return 1
    fi
    printf '%s\n' "$candidates" >> "$work/web-releases"
    page=$((page + 1))
  done
  newest=$(LC_ALL=C sort -r "$work/web-releases" | sed -n '1p')
  asset=${newest#*$'\t'}
  asset=${asset#buraq-web-}
  printf '%s\n' "${asset%.tar.gz}"
}

default_targets=0
if [ $# -eq 0 ]; then
  default_targets=1
  set -- "$(setting VITE_APP_URL)" "$(setting WEB_RECEIVE_URL)"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

verify_once() {
  local expect=$forced_expect offered gh_web address claimed version commit release base file expected files
  local path folder from to status check bad failed=0
  local checks=()

  if [ "$default_targets" = 1 ] && [ -z "$expect" ]; then
    offered=$(fetch -f "$(setting BURAQ_DEFAULT_SERVER)/v1/downloads") || { echo "the service did not say which release it offers" >&2; return 1; }
    expect=$(printf '%s' "$offered" | sed -n 's/.*"web"[[:space:]]*:[[:space:]]*{[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
    if [ -z "$expect" ]; then
      expect=$(printf '%s' "$offered" | sed -n 's/.*"cli"[[:space:]]*:[[:space:]]*{[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
    fi
    if [ -z "$expect" ]; then
      echo "the service did not name an expected web release in /v1/downloads" >&2
      return 1
    fi
    gh_web=$(latest_github_web_version) || { echo "could not read the latest promoted web release from GitHub" >&2; return 1; }
    if [ -z "$gh_web" ] || ! [[ $gh_web =~ $semver ]]; then
      echo "GitHub returned no valid promoted web release ('$gh_web')" >&2
      return 1
    fi
    if [ "$expect" != "$gh_web" ]; then
      echo "the service offers web v$expect, but the latest promoted web release on GitHub is v$gh_web" >&2
      return 1
    fi
  fi
  if [ -n "$expect" ] && ! [[ $expect =~ $semver ]]; then
    echo "expected release '$expect' is not a version" >&2
    return 1
  fi

  for address in "$@"; do
    address=${address%/}
    claimed=$(fetch -f "$address/release.json") || { echo "$address: no release.json" >&2; failed=1; continue; }
    version=$(printf '%s' "$claimed" | sed -n 's/.*"version":"\([0-9A-Za-z.-]*\)".*/\1/p')
    commit=$(printf '%s' "$claimed" | sed -n 's/.*"commit":"\([0-9a-f]\{40\}\)".*/\1/p')
    if [ -z "$version" ] || [ -z "$commit" ]; then
      echo "$address: release.json names no release" >&2; failed=1; continue
    fi
    if ! [[ $version =~ $semver ]]; then
      echo "$address: release.json names '$version', which is not a version" >&2; failed=1; continue
    fi
    if [ -n "$expect" ] && [ "$version" != "$expect" ]; then
      echo "$address serves v$version, but the release it should serve is v$expect" >&2; failed=1; continue
    fi

    release="$work/$version"
    if [ ! -d "$release/files" ]; then
      mkdir -p "$release/files"
      base="https://github.com/$repo/releases/download/v$version"
      for file in SHA256SUMS SHA256SUMS.sig "buraq-web-$version.tar.gz"; do
        fetch -fL -o "$release/$file" "$base/$file"
      done
      printf 'buraq namespaces="buraq-release" ssh-ed25519 %s\n' "$key" > "$release/allowed_signers"
      ssh-keygen -q -Y verify -f "$release/allowed_signers" -I buraq -n buraq-release \
        -s "$release/SHA256SUMS.sig" < "$release/SHA256SUMS" >/dev/null
      expected=$(awk -v f="buraq-web-$version.tar.gz" '$2 == f {print $1}' "$release/SHA256SUMS")
      if [ -z "$expected" ] || [ "$(hash < "$release/buraq-web-$version.tar.gz")" != "$expected" ]; then
        echo "v$version: the web app does not match the signed list" >&2
        rm -rf "$release"
        return 1
      fi
      tar xzf "$release/buraq-web-$version.tar.gz" -C "$release/files"
    fi
    files="$release/files"
    grep -q "\"commit\":\"$commit\"" "$files/release.json" || {
      echo "$address: claims commit $commit, which release v$version was not built from" >&2; failed=1; continue; }

    # Every path to check, with the released file it must equal.
    checks=()
    while IFS= read -r path; do
      case $path in
        ./_headers | ./_redirects) continue ;; # Settings for the server, never served.
        ./index.html) checks+=("/ index.html") ;;
        */index.html) folder=${path#.}; checks+=("${folder%index.html} ${path#./}") ;;
        *) checks+=("${path#.} ${path#./}") ;;
      esac
    done < <(cd "$files" && find . -type f | sort)
    # The app's own routes, such as /t/ where a link's key is read, and an unknown path.
    while read -r from to status; do
      [ "$status" = 200 ] && [ "$to" = / ] && checks+=("${from//\*/check} index.html")
    done < <(grep -v '^#' "$files/_redirects" 2>/dev/null || true)
    checks+=("/no-such-page-$RANDOM 404.html")

    bad=0
    for check in "${checks[@]}"; do
      path=${check%% *} file=${check#* }
      served=$(fetch -L "$address$path" | hash) || served=unreachable
      if [ "$served" != "$(hash < "$files/$file")" ]; then
        echo "$address$path differs from $file in v$version" >&2
        bad=1
      fi
    done
    if [ $bad = 0 ]; then
      echo "$address serves release v$version (commit ${commit:0:12}) exactly: ${#checks[@]} paths checked."
    else
      failed=1
    fi
  done
  return "$failed"
}

attempt=1
while true; do
  if verify_once "$@"; then
    exit 0
  fi
  if [ "$attempt" -ge "$attempts" ]; then
    exit 1
  fi
  echo "Mismatch on attempt $attempt/$attempts (a deploy may be in flight); retrying in ${delay}s..." >&2
  sleep "$delay"
  attempt=$((attempt + 1))
done
