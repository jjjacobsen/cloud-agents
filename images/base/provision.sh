#!/bin/bash
# Run once via sudo in a fresh Ubuntu 24.04 guest
set -euo pipefail

app=/opt/cloud-agents
base=$app/images/base
# shellcheck source=images/base/upgrade.sh
source "$base/upgrade.sh"
# shellcheck source=images/base/agent-docs.sh
source "$base/agent-docs.sh"
check_guest
maintain_packages provision
prepare_runtime provision
activate_runtime

useradd -m -s /bin/bash agent
useradd -m -s /bin/bash cloud-runner
maintain_chromium provision
install_shared_tools "$base"
chmod 700 /home/cloud-runner
install -d -o agent -g agent /home/agent/workspace
install -d -o cloud-runner -g cloud-runner -m 700 /home/cloud-runner/.local/state/cloud-agents
install -d -o "$SUDO_USER" -g cloud-runner -m 2750 /var/lib/cloud-link
sync_agent_docs "$app/docs/agent" "$app"

cd "$app/apps/runner"
npm ci --ignore-scripts --no-fund
tool=$PWD/node_modules/$(pi_env)
test -x "$tool"
ln -s "$tool" /usr/local/bin/cloud-agent-tools
echo 'cloud-runner ALL=(agent) NOPASSWD: /usr/local/bin/cloud-agent-tools' > /etc/sudoers.d/cloud-agent-tools
chmod 440 /etc/sudoers.d/cloud-agent-tools
visudo -cf /etc/sudoers.d/cloud-agent-tools
install -m 644 "$base/cloud-runner.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now --no-block cloud-runner.service
