#!/bin/bash
# Run once via sudo in a fresh ARM64 Lima guest
set -euo pipefail

apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git openssh-client

cd "$(mktemp -d)"
wget -q https://github.com/jdx/mise/releases/download/v2026.12.11/mise-v2026.12.11-linux-arm64.tar.gz -O mise.tar.gz
echo '18223fcfbae4602e8c3a79c15a35fbe45d289a5fb6a931406b95930b9715f231  mise.tar.gz' | sha256sum -c -
tar -xzf mise.tar.gz mise/bin/mise
install mise/bin/mise /usr/local/bin/mise
MISE_DATA_DIR=/opt/mise mise install node@24.22.1
for bin in node npm npx; do
  ln -s /opt/mise/installs/node/24.22.1/bin/"$bin" /usr/local/bin/"$bin"
done

useradd -m -s /bin/bash agent
useradd -m -s /bin/bash cloud-runner
bash /opt/cloud-agents/images/base/install-gh.sh
bash /opt/cloud-agents/images/base/install-tools.sh
bash /opt/cloud-agents/images/base/install-browser.sh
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
