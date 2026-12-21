#!/bin/bash
# Run once via sudo in a fresh ARM64 Lima guest
set -euo pipefail

base=/opt/cloud-agents/images/base
# shellcheck source=images/base/upgrade.sh
source "$base/upgrade.sh"
ubuntu_packages update -qq
ubuntu_packages install -y --no-install-recommends git openssh-client unattended-upgrades
install_runtime

useradd -m -s /bin/bash agent
useradd -m -s /bin/bash cloud-runner
install_shared_tools "$base"
configure_security_updates
chmod 700 /home/cloud-runner
install -d -o agent -g agent /home/agent/workspace
install -d -o cloud-runner -g cloud-runner -m 700 /home/cloud-runner/.config/cloud-agents /home/cloud-runner/.local/state/cloud-agents
install -d -o "$SUDO_USER" -g cloud-runner -m 2750 /var/lib/cloud-link

cd /opt/cloud-agents/apps/runner
npm ci --ignore-scripts --no-fund
ln -s "$PWD/node_modules/@earendil-works/pi-env/bin/pi-env-linux-arm64/pi-env" /usr/local/bin/cloud-agent-tools
echo 'cloud-runner ALL=(agent) NOPASSWD: /usr/local/bin/cloud-agent-tools' > /etc/sudoers.d/cloud-agent-tools
chmod 440 /etc/sudoers.d/cloud-agent-tools
visudo -cf /etc/sudoers.d/cloud-agent-tools
install -m 644 /opt/cloud-agents/images/base/cloud-runner.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now --no-block cloud-runner.service
