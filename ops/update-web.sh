#!/bin/bash
set -euo pipefail

state=$HOME/.local/state/cloud-agents-client
(umask 077; mkdir -p -- "$state")
result=$(mktemp -- "$state/.update-result.XXXXXX")
finish() {
  local status=$?
  if (( status == 0 )); then
    printf %s success
  else
    printf %s failed
  fi > "$result"
  mv -fT -- "$result" "$state/update-result"
  exit "$status"
}
trap finish EXIT

rm -f -- "$state/update-result"
script=$(realpath -- "${BASH_SOURCE[0]}")
cd -- "$(dirname -- "$script")/.."
export PATH="${2%/*}:$PATH"
"$2" ops/update-web.ts "$1" </dev/null
