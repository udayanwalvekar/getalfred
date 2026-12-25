#!/usr/bin/env bash
# Alfred's installer (from 0.13.0: Alfred is no longer on npm). It fetches the newest release, checks it, and hands over
# to the release's own setup (bin/alfred).
#
#   curl -fsSL https://udayan.co/alfred/install | bash                  set it up; run again: how it is, repair, remove
#   curl -fsSL https://udayan.co/alfred/install | bash -s uninstall     any word goes on to Alfred
#
# It needs nothing but macOS's own tools: no Node, no account. Keys are read from the terminal itself, never from
# standard input (which is this script). With no terminal (an agent runs it) the setup prints plain lines and asks nothing.
# Everything is in main(), called on the last line: a download cut off partway runs nothing.
set -euo pipefail

main() {
  # the same two places the updates come from (bin/cli): his site, then the public code's own releases
  local bases="https://udayan.co/alfred/releases https://github.com/udayanwalvekar/getalfred/releases"
  case "${ALFRED_RELEASES:-}" in web:*) bases="${ALFRED_RELEASES#web:}" ;; esac   # tests: a stand-in on this Mac
  fail() { printf 'error: %s\n' "$*" >&2; exit 1; }
  [ "$(uname -s)" = Darwin ] || fail "it runs on a Mac only."
  TMP="$(mktemp -d "${TMPDIR:-/tmp}/getalfred.XXXXXX")"
  trap 'rm -rf -- "$TMP"' EXIT
  get() {  # get URL FILE SECONDS: https only (or a stand-in on this Mac)
    case "$1" in
      http://127.0.0.1:*) curl -fsSL --connect-timeout 8 --max-time "$3" -o "$2" "$1" 2>/dev/null ;;
      *) curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 8 --max-time "$3" -o "$2" "$1" 2>/dev/null ;;
    esac
  }
  key() { /usr/bin/plutil -extract "$1" raw -o - "$TMP/latest.json" 2>/dev/null || true; }
  local base version file want got ok=
  for base in $bases; do
    get "$base/latest/download/latest.json" "$TMP/latest.json" 15 || continue
    version="$(key version)"; file="$(key file)"; want="$(key integrity)"
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$file" =~ ^[a-z0-9][a-z0-9.-]*\.tgz$ && "$want" =~ ^sha512-[A-Za-z0-9+/]+=*$ ]] || continue
    get "$base/download/v$version/$file" "$TMP/$file" 900 || continue
    got="sha512-$(/usr/bin/openssl dgst -sha512 -binary "$TMP/$file" | /usr/bin/openssl base64 -A)"
    [ "$got" = "$want" ] || fail "the download does not match its published checksum. Nothing was installed."
    ok=1; break
  done
  [ -n "$ok" ] || fail "could not download it. Check the internet connection, then run this again. Nothing was installed."
  if /usr/bin/tar -tzf "$TMP/$file" | grep -qE '(^/|(^|/)\.\.(/|$))'; then fail "the release has an unsafe path. Nothing was installed."; fi
  /usr/bin/tar -xzf "$TMP/$file" -C "$TMP"
  [ -f "$TMP/package/bin/alfred" ] || fail "the release is not complete. Nothing was installed."
  local code=0
  /bin/zsh "$TMP/package/bin/alfred" "$@" </dev/null || code=$?   # (it opens the terminal itself)
  exit "$code"
}
main "$@"
