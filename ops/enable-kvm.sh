#!/bin/bash
# Run on the Debian or Ubuntu KVM host as root.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset NODE_OPTIONS NODE_PATH TAR_OPTIONS

fail() { printf '%s\n' "$*" >&2; exit 1; }
usage() {
  fail 'Usage: bash ops/enable-kvm.sh {local|WEB_HOST} --host HOST_ID
       bash ops/enable-kvm.sh --refresh-host HOST_ID'
}

refresh=false
if [[ ${1:-} == --refresh-host ]]; then
  [[ $# == 2 ]] || usage
  refresh=true host=$2
else
  [[ $# == 3 && $2 == --host ]] || usage
  web=$1 host=$3
fi
[[ $host =~ ^[a-z0-9]+(-[a-z0-9]+)*$ && ${#host} -le 32 ]] || usage
[[ $EUID == 0 ]] || fail 'Run on the KVM host as root. For deployment, configure sudo -n.'
cd "$(dirname "$0")/.."

image_url=https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261105/ubuntu-24.04-minimal-cloudimg
arm_digest=3dc8370d923978d4b610fa7964d1b36ba040eefb43198809ca5bc8ac51777b18
case "$(uname -sm)" in
  'Linux aarch64') image_arch=arm64 digest=$arm_digest qemu=qemu-system-aarch64 ;;
  'Linux x86_64') image_arch=amd64 digest=406630c08b5e545fcc7209854b129d47e3af822db128c9f19336593b5a2d3fe0 qemu=qemu-system-x86_64 ;;
  *) fail 'KVM requires Linux ARM64 or x86_64.' ;;
esac
[[ -c /dev/kvm ]] || fail 'Enable KVM and check /dev/kvm.'
for tool in "$qemu" qemu-img genisoimage ssh ssh-keygen systemctl nft ip; do
  command -v "$tool" >/dev/null || fail "Install $tool before setup."
done

lib=/usr/local/lib/cloud-agents-kvm
current=$lib/current
state=/var/lib/cloud-agents-kvm
config=$state/config.json
web_config=$state/web-host
base=$state/base.img
units=/etc/systemd/system
worker=cloud-agents-kvm.service
network=cloud-agents-kvm-network.service
tunnel=cloud-agents-kvm-tunnel.service
template=cloud-agents-kvm@.service

for dir in "$lib" "$state" "$state/vms"; do
  [[ ! -L $dir ]] || fail "Expected a directory, not a symbolic link: $dir"
done
getent group kvm >/dev/null || fail 'The kvm group is required.'
if ! $refresh; then
  getent group cloud-kvm >/dev/null || groupadd --system cloud-kvm
  install -d -o root -g cloud-kvm -m 0750 -- "$lib"
  install -d -o root -g cloud-kvm -m 0710 -- "$state" "$state/vms"
fi
exec 9>>"$state/install.lock"
flock -n 9 || fail 'Another KVM setup or refresh is running.'

previous=
if [[ -L $current ]]; then
  previous=$(readlink -- "$current")
  [[ $previous =~ ^release\.[a-zA-Z0-9]{8}$ && -d $lib/$previous && ! -L $lib/$previous ]] || fail "Invalid KVM source link: $current"
else
  [[ ! -e $current ]] || fail "Expected a managed link: $current"
fi
if $refresh; then
  [[ -f $config && ! -L $config && -n $previous && -f $units/$worker ]] || fail 'Set up the KVM worker before refreshing it.'
  node=$current/node
  if grep -Fxq 'Environment=CLOUD_KVM_LOCAL=1' "$units/$worker"; then
    [[ ! -e $units/$tunnel && ! -L $units/$tunnel ]] || fail 'A local KVM worker must not have a web tunnel unit.'
    web=local
  else
    [[ -f $web_config && ! -L $web_config ]] || fail "Save the web DNS name or IPv4 address in $web_config before refreshing this remote KVM worker."
    web=$(<"$web_config")
    [[ $web != local ]] || fail "Expected a web DNS name or IPv4 address in $web_config, not 'local'."
  fi
else
  [[ ! -e $config && ! -L $config && -z $previous ]] || fail 'This KVM worker is already installed. Use --refresh-host.'
  node=${NODE_BIN:-$(command -v node || :)}
  [[ -n $node && -x $node ]] || fail 'Provide the absolute path to a Node 24 executable in NODE_BIN.'
fi

release=$(mktemp -d "$lib/release.XXXXXXXX")
tmp=
cleanup() {
  if [[ -n $tmp ]]; then rm -rf -- "$tmp"; fi
  if [[ ! $release -ef $current ]]; then rm -rf -- "$release"; fi
}
trap cleanup EXIT
tmp=$(mktemp -d "$state/.setup.XXXXXXXX")
paths=(ops/{enable-kvm,kvm-network,kvm-vm,allow-sudo,web-tunnel}.sh ops/{kvm,kvm-machine,runner-link,relay-key,archive,runner-archive}.ts
  "ops/$template" "ops/$network" apps/runner/*.ts apps/runner/package{,-lock}.json packages/protocol images/base docs/agent)
if [[ -s packages/protocol/REVISION ]]; then
  tar --exclude='.*' --exclude=node_modules -cf - -- "${paths[@]}" |
    tar --no-same-owner --no-same-permissions -xf - -C "$release"
else
  $refresh && fail 'The refresh source must include packages/protocol/REVISION.'
  revision=$(git rev-parse HEAD)
  git archive "$revision" -- "${paths[@]}" | tar --no-same-owner --no-same-permissions -xf - -C "$release"
  printf '%s\n' "$revision" > "$release/packages/protocol/REVISION"
fi
[[ -z $(find "$release" ! -type d ! -type f -print -quit) ]] || fail 'Expected only regular files and directories in KVM source.'
chmod -R u=rwX,go=rX -- "$release"
chmod 0755 -- "$release/ops/"{kvm-network,kvm-vm}.sh
install -o root -g root -m 0755 -- "$node" "$release/node"
[[ $(timeout -k 2s 10s "$release/node" -e 'if (process.versions.node.split(".")[0] === "24") console.log(process.execPath)') == "$release/node" ]] || fail 'Provide an actual Node 24 executable, not a shim.'

if $refresh; then
  [[ $(timeout -k 2s 10s "$release/node" -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).host' "$config") == "$host" ]] || fail 'No matching KVM host registration.'
  check_config=$config
else
  printf '{"host":"%s"}\n' "$host" > "$tmp/config.json"
  check_config=$tmp/config.json
fi
timeout -k 2s 15s "$release/node" "$release/ops/kvm.ts" --check "$check_config"
if [[ $web != local ]]; then /bin/bash "$release/ops/web-tunnel.sh" check "$web"; fi

lima=$release/images/base/lima.yaml
if ! grep -Fxq -- "- location: $image_url-arm64.img" "$lima" || ! grep -Fxq -- "  digest: sha256:$arm_digest" "$lima"; then
  fail 'The KVM ARM64 base pin does not match images/base/lima.yaml.'
fi
image=$base
if ! $refresh && [[ -n ${BASE_IMAGE:-} || ( ! -e $base && ! -L $base ) ]]; then
  image=$tmp/base.img
  if [[ -n ${BASE_IMAGE:-} ]]; then
    [[ -f $BASE_IMAGE ]] || fail 'BASE_IMAGE must name the pinned Ubuntu image.'
    install -o root -g root -m 0600 -- "$BASE_IMAGE" "$image"
  else
    curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --connect-timeout 10 --max-time 600 --output "$image" "$image_url-$image_arch.img"
  fi
fi
if [[ ! -f $image || -L $image || $(stat -c '%u:%h' -- "$image") != 0:1 ]] || (( 8#$(stat -c '%a' -- "$image") & 022 )); then
  fail 'The KVM base must be a regular root-owned file with no hard links or group or other write access.'
fi
chown root:root -- "$image"
chmod 0600 -- "$image"
printf '%s  %s\n' "$digest" "$image" | timeout -k 5s 3m sha256sum --check --status || fail 'The KVM base SHA-256 does not match the pinned Ubuntu image.'
if [[ $image != "$base" ]]; then mv -fT -- "$image" "$base"; fi
relay=$("$release/node" "$release/ops/relay-key.ts" provision "$host" "$state/broker-relay.key")

if ! $refresh; then
  {
    printf '[Unit]\nDescription=Cloud Agents KVM worker\nRequires=%s\nAfter=%s\n' "$network" "$network"
    if [[ $web != local ]]; then printf 'Wants=%s\nAfter=%s\n' "$tunnel" "$tunnel"; fi
    printf '\n[Service]\nType=exec\nExecStart=%s/node %s/ops/kvm.ts\n' "$current" "$current"
    printf 'Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin\n'
    if [[ $web == local ]]; then printf 'Environment=CLOUD_KVM_LOCAL=1\n'; fi
    printf 'UMask=0077\nRestart=on-failure\nRestartSec=3\nTimeoutStopSec=30\n\n[Install]\nWantedBy=multi-user.target\n'
  } > "$tmp/$worker"
  install -o root -g root -m 0644 -- "$tmp/$worker" "$units/$worker"
  install -o root -g root -m 0600 -- "$check_config" "$config"
  if [[ $web != local ]]; then
    printf '%s\n' "$web" > "$tmp/web-host"
    install -o root -g root -m 0600 -- "$tmp/web-host" "$web_config"
  fi
fi
if [[ $web != local ]]; then
  install -o root -g root -m 0644 /dev/stdin "$units/$tunnel" <<UNIT
[Unit]
Description=Cloud Agents KVM web tunnel
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
ExecStart=/bin/bash $current/ops/web-tunnel.sh run $web
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
fi
install -o root -g root -m 0644 -- "$release/ops/$network" "$release/ops/$template" "$units/"
chown root:cloud-kvm -- "$release"
chmod 0750 -- "$release"
ln -s -- "${release##*/}" "$release/.current"
mv -fT -- "$release/.current" "$current"

ctl() { timeout -k 5s 3m systemctl "$@"; }
ctl daemon-reload
ctl enable "$network"
ctl reload-or-restart "$network"
"$current/ops/kvm-network.sh" check
if [[ $web != local ]]; then
  ctl enable "$tunnel"
  ctl restart "$tunnel"
fi
# The worker enables each VM only after it verifies startup and isolation.
ctl enable "$worker"
ctl restart "$worker"
ctl is-active "$worker"
if [[ -n $previous ]]; then rm -rf -- "${lib:?}/$previous"; fi
printf '%s\n' "$relay"
