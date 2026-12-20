#!/bin/bash
set +x
set -euo pipefail

fail() {
  printf 'agent-device: %s\n' "$1" >&2
  exit 1
}

[[ $(/usr/bin/id -un) == agent ]] || fail 'Run as agent.'

unset "${!AGENT_DEVICE_@}" "${!NODE_@}"
export PATH=/usr/local/bin:/usr/bin:/bin
# Ignore user and project defaults.
export AGENT_DEVICE_CONFIG=/run/cloud-android/config.json
export AGENT_DEVICE_NO_UPDATE_NOTIFIER=1
cli=/usr/local/libexec/agent-device

case ${1-} in
  help|--help|--version) exec "$cli" "$@" ;;
  devices|open|snapshot|screenshot|press|fill|scroll|wait|close) ;;
  record)
    case ${2-} in
      start|stop) ;;
      *) fail 'Use record start [path] or record stop.' ;;
    esac
    ;;
  install)
    [[ $# == 2 || ( $# == 3 && $3 == --json ) ]] || fail 'Use install <local.apk> [--json].'
    apk=$2
    [[ ${apk,,} == *.apk && -f $apk && -r $apk ]] || fail 'Specify a readable local APK file.'
    [[ $apk == /* ]] || apk=$PWD/$apk
    set -- install "$apk" "${@:3}"
    ;;
  *) fail 'Use devices, install, open, snapshot, screenshot, press, fill, scroll, wait, record, or close.' ;;
esac

for arg in "${@:2}"; do
  flag=${arg%%=*}
  case $flag in
    --config|--remote-config|--state-dir|--daemon-*|--tenant|--run-id|--lease-*|--session*|\
    --platform|--serial|--device|--udid|--target|--android-device-allowlist|--ios-simulator-device-set|\
    --os|--image-tag|--physical|--surface|--shutdown|--save-script|--launch-console|--launch-args|\
    --metro-host|--metro-port|--bundle-url)
      fail "Not available in the guest: $flag"
      ;;
  esac
done

export AGENT_DEVICE_DAEMON_BASE_URL=http://127.0.0.1:14310/agent-device
export AGENT_DEVICE_DAEMON_TRANSPORT=http
# The attach operation owns this directory. Do not save a connection profile.
export AGENT_DEVICE_STATE_DIR=/run/cloud-android/client
export AGENT_DEVICE_PLATFORM=android
case $1 in
  open|install) set -- "$@" --serial emulator-5560 ;;
esac
export AGENT_DEVICE_SESSION=cloud-android

token=$(< /run/cloud-android/token) && [[ -n $token ]] || fail 'Android access is not attached.'
AGENT_DEVICE_DAEMON_AUTH_TOKEN=$token exec "$cli" "$@"
