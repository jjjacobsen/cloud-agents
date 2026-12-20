#!/bin/bash
# Run via sudo after provision.sh in an Ubuntu 24.04 ARM64 guest.
set -euo pipefail

# shellcheck source=/dev/null
. /etc/os-release
if [[ $EUID != 0 || $ID != ubuntu || $VERSION_ID != 24.04 || $(uname -m) != aarch64 ]]; then
  echo 'Run via sudo in an Ubuntu 24.04 ARM64 guest.' >&2
  exit 1
fi

base_dir=$(dirname "$(realpath "$0")")
agent_uid=$(id -u agent)
cd /

export MISE_DATA_DIR=/opt/mise
tool=aqua:vercel-labs/agent-browser@0.45.1
/usr/local/bin/mise install "$tool"
agent_browser_bin=$(/usr/local/bin/mise which --tool="$tool" agent-browser)

apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends snapd dbus-user-session
snap wait system seed.loaded
if ! snap list chromium >/dev/null 2>&1; then
  snap install chromium --channel=latest/stable
fi

# Snap needs the agent's user bus even when the runner launches it via sudo.
loginctl enable-linger agent
systemctl start "user@$agent_uid.service"
runuser -u agent -- install -d -m 700 /home/agent/snap/chromium/common/cloud-agents-profile

install -d /usr/local/libexec
install -m 755 "$agent_browser_bin" /usr/local/libexec/agent-browser
install -m 755 "$base_dir/browser-agent-browser.sh" /usr/local/bin/agent-browser
