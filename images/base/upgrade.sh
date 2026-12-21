#!/bin/bash
# Package and tool maintenance shared by provisioning and guest upgrades.
set -euo pipefail

ubuntu_packages() {
  DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get \
    -o DPkg::Lock::Timeout=120 -o Acquire::Retries=2 -o Acquire::http::Timeout=30 \
    -o Dpkg::Options::=--force-confold "$@"
}

configure_security_updates() {
  cat >/etc/apt/apt.conf.d/99cloud-agents-unattended-upgrades <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "false";
APT
  systemctl enable --now apt-daily.timer apt-daily-upgrade.timer
}

install_runtime() (
  local tmp mise_version=2026.12.11 node_version=24.22.1 bin
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  cd "$tmp"
  wget -q --timeout=30 --tries=3 "https://github.com/jdx/mise/releases/download/v$mise_version/mise-v$mise_version-linux-arm64.tar.gz" -O mise.tar.gz
  echo '18223fcfbae4602e8c3a79c15a35fbe45d289a5fb6a931406b95930b9715f231  mise.tar.gz' | sha256sum -c -
  tar -xzf mise.tar.gz mise/bin/mise
  install -m 755 mise/bin/mise /usr/local/bin/mise
  cd /
  MISE_DATA_DIR=/opt/mise /usr/local/bin/mise install "node@$node_version"
  for bin in node npm npx; do
    ln -sfnT "/opt/mise/installs/node/$node_version/bin/$bin" "/usr/local/bin/$bin"
  done
)

install_shared_tools() {
  local base=$1
  bash "$base/install-gh.sh"
  bash "$base/install-tools.sh"
  bash "$base/install-browser.sh"
}

upgrade_guest() (
  local scripts=$1
  export NEEDRESTART_MODE=l
  # shellcheck source=/dev/null
  source /etc/os-release
  if [[ $EUID != 0 || $ID != ubuntu || $VERSION_ID != 24.04 || $(uname -m) != aarch64 ]]; then
    echo 'Expected an Ubuntu 24.04 ARM64 guest.' >&2
    exit 1
  fi
  ubuntu_packages update -qq
  ubuntu_packages upgrade -y --with-new-pkgs
  ubuntu_packages install -y --no-install-recommends unattended-upgrades
  install_runtime
  install_shared_tools "$scripts"
  snap refresh chromium
  configure_security_updates
)
