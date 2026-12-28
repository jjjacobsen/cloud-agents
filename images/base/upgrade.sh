#!/bin/bash
# Package and tool maintenance shared by provisioning and guest upgrades.
set -euo pipefail

mise_version=2026.12.17 node_version=24.24.0 mise_data=/opt/mise
mise_sha_arm64=c7d8159bbfa8539d91153066784d19de8f7c204f870dd2ad11f1bb12590dfb6a
mise_sha_x64=1329f4460fb0b3cb086a9ed41d638bc962061e2830371bbc2d3e2e9828c12da6
node_bin=$mise_data/installs/node/$node_version/bin

check_guest() {
  local machine
  machine=$(uname -m)
  # shellcheck source=/dev/null
  source /etc/os-release
  if [[ $EUID != 0 || $ID != ubuntu || $VERSION_ID != 24.04 || ( $machine != aarch64 && $machine != x86_64 ) ]]; then
    echo 'Expected an Ubuntu 24.04 ARM64 or AMD64 guest.' >&2
    return 1
  fi
  case $machine in
    aarch64) linux_arch=arm64 mise_sha=$mise_sha_arm64 ;;
    x86_64) linux_arch=x64 mise_sha=$mise_sha_x64 ;;
  esac
}

pi_env() {
  printf '@earendil-works/pi-env/bin/pi-env-linux-%s/pi-env\n' "$linux_arch"
}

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

maintain_packages() {
  ubuntu_packages update --error-on=any -qq
  if [[ $1 == upgrade ]]; then
    ubuntu_packages upgrade -y --with-new-pkgs
  fi
  ubuntu_packages install -y --no-install-recommends \
    git openssh-client unattended-upgrades snapd dbus-user-session \
    fontconfig fonts-dejavu-core fonts-liberation
  configure_security_updates
}

install_mise() (
  local tmp
  if [[ -x /usr/local/bin/mise && $(/usr/local/bin/mise --version) == "$mise_version "* ]]; then
    return
  fi
  tmp=$(mktemp -d)
  trap 'rm -rf -- "$tmp"' EXIT
  cd "$tmp"
  wget -q --timeout=30 --tries=3 "https://github.com/jdx/mise/releases/download/v$mise_version/mise-v$mise_version-linux-$linux_arch.tar.gz" -O mise.tar.gz
  printf '%s  mise.tar.gz\n' "$mise_sha" | sha256sum -c -
  tar -xzf mise.tar.gz mise/bin/mise
  install -m 755 mise/bin/mise /usr/local/bin/mise
)

prepare_runtime() (
  if [[ -x $node_bin/node && -x $node_bin/npm && -x $node_bin/npx ]]; then
    if [[ $1 == upgrade ]]; then install_mise; fi
    return
  fi
  install_mise
  cd /
  MISE_DATA_DIR=$mise_data /usr/local/bin/mise install "node@$node_version"
)

activate_runtime() {
  local bin
  for bin in node npm npx; do
    ln -sfnT "$node_bin/$bin" "/usr/local/bin/$bin"
  done
}

maintain_chromium() {
  timeout -k 10s 2m snap wait system seed.loaded
  if timeout -k 10s 30s snap list chromium >/dev/null 2>&1; then
    if [[ $1 == upgrade ]]; then
      timeout -k 10s 10m snap refresh chromium
    fi
  else
    timeout -k 10s 10m snap install chromium --channel=latest/stable
  fi
}

install_shared_tools() {
  local base=$1
  bash "$base/install-gh.sh"
  bash "$base/install-tools.sh"
  bash "$base/install-browser.sh"
}
