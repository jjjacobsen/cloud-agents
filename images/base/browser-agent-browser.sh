#!/bin/sh
set -eu

if [ "$(id -un)" != agent ]; then
  echo 'Run agent-browser as the VM agent user.' >&2
  exit 1
fi

umask 077
XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XDG_RUNTIME_DIR
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
export AGENT_BROWSER_EXECUTABLE_PATH=/snap/bin/chromium
export AGENT_BROWSER_PROFILE=/home/agent/snap/chromium/common/cloud-agents-profile
exec /usr/local/libexec/agent-browser --headed false "$@"
