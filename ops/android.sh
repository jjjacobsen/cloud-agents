#!/bin/bash
# Run on the Mac as the Lima owner
set -euo pipefail
umask 077
cd "$(dirname "$0")"
ops=$PWD
# shellcheck source=ops/enable-mac.sh
source ./enable-mac.sh
mac_setup
root="$HOME/.local/share/cloud-agents/android"
label=local.cloud-agents.android
plist="$agents/$label.plist"
export ANDROID_AVD_HOME="$root/avd"
export ANDROID_HOME JAVA_HOME PATH
ANDROID_HOME="$(mise where android-sdk@22.0)"
JAVA_HOME="$(mise where java@temurin-17)/Contents/Home"
PATH="$(dirname "$(node24)"):$ANDROID_HOME/platform-tools:$PATH"
export AGENT_DEVICE_DAEMON_POLICY="$ops/android-policy.json"
serial='emulator-5560'
name=mobile-test

case $1 in
  setup)
    cli=$(mise which agent-device)
    [[ $("$cli" --version) == *0.21.36* ]]
    mkdir -p "$ANDROID_AVD_HOME"
    if [[ ! -f $ANDROID_AVD_HOME/$name.ini ]]; then
      "$ANDROID_HOME/cmdline-tools/22.0/bin/avdmanager" create avd -n "$name" -k 'system-images;android-36;google_apis;arm64-v8a' -d pixel_6 <<< no
    fi
    printf '%s\n' "$cli" > "$root/cli"
    exit 0 ;;
  attach-android)
    vm=$2
    valid_name "$vm" && [[ ! -f $plist && -f $root/cli ]] || exit 1
    # shellcheck disable=SC2016
    pack android-guest.sh cloud-device.sh | guest 'set -e
      work=$(mktemp -d)
      cd "$work"
      tar xf -
      sudo bash android-guest.sh < cloud-device.sh
      rm android-guest.sh cloud-device.sh
      rmdir "$work"'
    supervise android /bin/bash "$dir/current/ops/android.sh" serve "$vm"
    exit 0 ;;
  detach-android)
    [[ $(plutil -extract ProgramArguments.3 raw "$plist") == "$2" ]]
    launchctl bootout "$domain/$label"
    rm "$plist"
    exit 0 ;;
  serve) vm=$2; valid_name "$vm" ;;
  *) exit 1 ;;
esac

cd "$root"
api="$root/api.sock"
rm -f ready
mkdir -p tmp
export TMPDIR="$root/tmp/"
cli=$(<cli)
[[ $("$cli" --version) == *0.21.36* ]]
ssh_opts=(-S none -F "${LIMA_HOME:-$HOME/.lima}/$vm/ssh.config" -T -o BatchMode=yes -o ConnectTimeout=8
  -o StrictHostKeyChecking=yes -o ForwardAgent=no
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=10 -o ServerAliveCountMax=2)
ssh "${ssh_opts[@]}" -o ClearAllForwardings=yes "lima-$vm" true
# shellcheck disable=SC2329
cleanup() {
  rm -f ready proxy.out
  for pid in ${link:-} ${proxy:-} ${emulator:-}; do kill "$pid" 2>/dev/null || :; done
  rm -f "$api"
  if [[ -n ${proxy:-} ]]; then "$cli" daemon stop --state-dir "$root/daemon"; fi
}
trap cleanup EXIT
trap 'exit 1' TERM INT
"$ANDROID_HOME/emulator/emulator" -avd "$name" -port 5560 -no-window -no-audio -no-snapshot -gpu software -feature -Uwb,-WiFiPacketStream -cores 2 -no-boot-anim -no-metrics >/dev/null 2>&1 &
emulator=$!
for ((i=0; i<120; i++)); do
  kill -0 "$emulator"
  if [[ $(adb -s "$serial" shell getprop sys.boot_completed 2>/dev/null) == 1 ]]; then break; fi
  sleep 2
done
[[ $i -lt 120 && $(adb -s "$serial" emu avd name | tr -d '\r') == "$name"$'\n'OK ]]
kill -0 "$emulator"
# Keep the proxy's upstream daemon alive until bridge cleanup.
AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS=0 \
  "$cli" proxy --host 127.0.0.1 --port 14310 --state-dir "$root/daemon" > proxy.out &
proxy=$!
sleep 1
for ((i=0; i<60; i++)); do
  kill -0 "$proxy"
  token=$(awk '/Daemon auth token:/ {print $NF}' proxy.out)
  if [[ $token =~ ^[a-f0-9]{64}$ ]]; then break; fi
  sleep 1
done
rm -f proxy.out
[[ $i -lt 60 ]]
# Only this emulator gets the assigned VM's development API. No Mac TCP listener.
ssh "${ssh_opts[@]}" -o StreamLocalBindUnlink=yes -L "$api:127.0.0.1:54321" \
  -R 127.0.0.1:14310:127.0.0.1:14310 "lima-$vm" '
  set -e
  sudo install -d -m 0750 -g agent /run/cloud-android
  echo "{}" | sudo tee /run/cloud-android/config.json >/dev/null
  sudo install -d -m 0700 -o agent /run/cloud-android/client
  sudo install -m 0640 -g agent /dev/null /run/cloud-android/token
  sudo tee /run/cloud-android/token >/dev/null
  trap "sudo rm -f /run/cloud-android/token" EXIT
  cd /
  sudo -Hu agent /usr/local/bin/agent-device devices --json | grep -q emulator-5560
  echo connected
  sleep infinity' <<< "$token" > connection &
link=$!
while kill -0 "$link" && kill -0 "$proxy" && kill -0 "$emulator"; do
  if [[ ! -f ready ]] && grep -qx connected connection; then
    adb -s "$serial" reverse --no-rebind tcp:54321 "localfilesystem:$api"
    echo $$ > ready
  fi
  sleep 2
done
exit 1
