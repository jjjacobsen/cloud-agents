#!/bin/bash
# Run via sudo in an Ubuntu 24.04 guest with mise and Node installed
set -euo pipefail

base_dir=$(dirname "$(realpath "$0")")
# shellcheck source=images/base/upgrade.sh
source "$base_dir/upgrade.sh"
check_guest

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

gcloud_version=596.0.2
gcloud_sha_arm64=30a6304684631dde78e612c28a341bb96428b88a119f988f026e5ed8c4212868
gcloud_sha_x64=afa23b16c3c9fafd20eaab4b538d945584d8d5696adcd4a4183f0cc878ca974b
case $linux_arch in
  arm64) gws_arch=aarch64 gcloud_arch=arm gcloud_sha=$gcloud_sha_arm64 yt_dlp_asset=yt-dlp_linux_aarch64 ;;
  x64) gws_arch=x86_64 gcloud_arch=x86_64 gcloud_sha=$gcloud_sha_x64 yt_dlp_asset=yt-dlp_linux ;;
esac
install_tool "github:googleworkspace/cli[asset_pattern=google-workspace-cli-$gws_arch-unknown-linux-gnu.tar.gz]@0.22.5" gws

gcloud_url=https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/google-cloud-cli-$gcloud_version-linux-$gcloud_arch.tar.gz
install_tool "http:gcloud[url=$gcloud_url,checksum=sha256:$gcloud_sha,bin_path=google-cloud-sdk/bin]@$gcloud_version" gcloud

install_tool npm:clerk@4.8.0 clerk
install_tool "github:resend/resend-cli[asset_pattern=resend-linux-$linux_arch.tar.gz]@2.36.0" resend
install_tool turso@1.0.34 turso
install_tool "github:yt-dlp/yt-dlp[asset_pattern=$yt_dlp_asset,bin=yt-dlp]@2026.12.12" yt-dlp
install_tool conda:ffmpeg@9.1.0 ffmpeg ffprobe
install_tool 'npm:obsidian-headless[allow_builds=better-sqlite3]@0.0.14' ob
