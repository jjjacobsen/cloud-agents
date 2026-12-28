#!/bin/bash
# Run via sudo after installing Chromium in an Ubuntu 24.04 guest.
set -euo pipefail

base_dir=$(dirname "$(realpath "$0")")
# shellcheck source=images/base/upgrade.sh
source "$base_dir/upgrade.sh"
check_guest
agent_uid=$(id -u agent)
cd /

export MISE_DATA_DIR=/opt/mise
tool=aqua:vercel-labs/agent-browser@0.45.1
/usr/local/bin/mise install "$tool"
agent_browser_bin=$(/usr/local/bin/mise which --tool="$tool" agent-browser)

# Snap needs the agent's user bus even when the runner launches it via sudo.
loginctl enable-linger agent
systemctl start "user@$agent_uid.service"
runuser -u agent -- install -d -m 700 /home/agent/snap/chromium/common/cloud-agents-profile

install -d /usr/local/libexec
install -m 755 "$agent_browser_bin" /usr/local/libexec/agent-browser
install -m 755 "$base_dir/browser-agent-browser.sh" /usr/local/bin/agent-browser
