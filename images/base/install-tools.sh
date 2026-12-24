#!/bin/bash
# Run via sudo in an ARM64 Linux guest with mise and Node installed
set -euo pipefail

if [[ $EUID != 0 || $(uname -sm) != 'Linux aarch64' ]]; then
  echo 'Run this script via sudo in an ARM64 Linux guest.' >&2
  exit 1
fi

cd /
umask 022
export MISE_DATA_DIR=/opt/mise

install_tool() {
  local tool=$1 bin path
  shift
  /usr/local/bin/mise install "$tool"
  for bin in "$@"; do
    path=$(/usr/local/bin/mise which --tool="$tool" "$bin")
    ln -sfnT -- "$path" "/usr/local/bin/$bin"
  done
}

# The mise `cf` alias is Cloud Foundry, not Cloudflare.
install_tool npm:cf@1.4.0 cf
install_tool npm:vercel@69.10.0 vercel
install_tool supabase@3.8.0 supabase
install_tool 'github:googleworkspace/cli[asset_pattern=google-workspace-cli-aarch64-unknown-linux-gnu.tar.gz]@0.22.5' gws

# Google's versioned ARM64 archive includes Python and needs no setup script.
gcloud_url=https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/google-cloud-cli-596.0.2-linux-arm.tar.gz
gcloud_sha=30a6304684631dde78e612c28a341bb96428b88a119f988f026e5ed8c4212868
install_tool "http:gcloud[url=$gcloud_url,checksum=sha256:$gcloud_sha,bin_path=google-cloud-sdk/bin]@596.0.2" gcloud

install_tool npm:clerk@4.8.0 clerk
install_tool 'github:resend/resend-cli[asset_pattern=resend-linux-arm64.tar.gz]@2.36.0' resend
install_tool turso@1.0.34 turso
install_tool 'github:yt-dlp/yt-dlp[asset_pattern=yt-dlp_linux_aarch64,bin=yt-dlp]@2026.12.12' yt-dlp
install_tool conda:ffmpeg@9.1.0 ffmpeg ffprobe
install_tool 'npm:obsidian-headless[allow_builds=better-sqlite3]@0.0.14' ob
