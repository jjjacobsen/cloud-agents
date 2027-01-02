#!/bin/bash
# Run as the operator on the private Proxmox VE node.
set -euo pipefail
umask 077
export PATH="$HOME/.local/bin:$PATH"
cd "$(dirname "$0")/.."

usage() {
  printf 'Usage: bash ops/enable-proxmox.sh WEB_HOST --host HOST_ID --template VMID --subnet PRIVATE_IPV4_CIDR\n       bash ops/enable-proxmox.sh --refresh-host HOST_ID\n' >&2
  exit 1
}

if [[ $EUID != 0 || ! -d /etc/pve/local/qemu-server ]]; then
  echo 'Run on the Proxmox VE node with local administrator privileges.' >&2
  exit 1
fi

node24() {
  local exe check='if (!process.version.startsWith("v24.")) process.exit(1); console.log(process.execPath)'
  if command -v mise >/dev/null && exe=$(mise which node 2>/dev/null) && "$exe" -e "$check"; then return; fi
  if node -e "$check"; then return; fi
  echo 'Install Node 24 on the node with mise or on the administrator PATH first.' >&2
  return 1
}

refresh=false
if [[ ${1:-} == --refresh-host ]]; then
  [[ $# == 2 ]] || usage
  refresh=true
  host=$2
else
  [[ $# == 7 && $2 == --host && $4 == --template && $6 == --subnet ]] || usage
  web=$1 host=$3 template=$5 subnet=$7
fi
[[ $host =~ ^[a-z0-9]+(-[a-z0-9]+)*$ && ${#host} -le 32 ]] || usage

export MISE_TRUSTED_CONFIG_PATHS="$PWD"
node=$(node24)
dir=/var/lib/cloud-agents-proxmox
unit=cloud-agents-proxmox.service
install -d -m 700 "$dir" "$dir/vms"
exec 9>"$dir/install.lock"
flock -n 9
stage=$(mktemp -d "$dir/.stage.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/source"

paths=(ops/{enable-proxmox,web-tunnel}.sh ops/{proxmox,runner-link,relay-key,runner-archive}.ts apps/runner/*.ts apps/runner/package{,-lock}.json packages/protocol images/base docs/agent)
if $refresh; then
  [[ $("$node" -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).host' "$dir/config.json") == "$host" ]]
  [[ -s packages/protocol/REVISION ]]
  tar --exclude='.*' --exclude=node_modules -cf - "${paths[@]}" | tar -xf - -C "$stage/source"
  config="$dir/config.json"
else
  if [[ -e $dir/config.json ]]; then
    echo 'This node already has a Cloud Agents Proxmox worker.' >&2
    exit 1
  fi
  config="$stage/config.json"
  pve_node=$(basename "$(readlink -f /etc/pve/local)")
  "$node" -e '
    const [host, node, web, template, subnet] = process.argv.slice(1);
    console.log(JSON.stringify({ host, node, web, template: Number(template), subnet }));
  ' -- "$host" "$pve_node" "$web" "$template" "$subnet" > "$config"
  revision=$(git rev-parse HEAD)
  git archive "$revision" -- "${paths[@]}" | tar -xf - -C "$stage/source"
  printf '%s\n' "$revision" > "$stage/source/packages/protocol/REVISION"
fi

chmod -R a+rX "$stage/source"
ln -s "$node" "$stage/source/node"
"$node" "$stage/source/ops/proxmox.ts" --check "$config"
key=$dir/broker-relay.key
key_exists=false
if [[ -f $key ]]; then key_exists=true; fi
relay=$("$node" "$stage/source/ops/relay-key.ts" provision "$host" "$key")
if $refresh && $key_exists && [[ -d $dir/current && $node -ef $dir/current/node ]] &&
    diff -qr -- "$stage/source" "$dir/current" >/dev/null && systemctl is-active --quiet "$unit"; then
  printf '%s\n' "$relay"
  exit 0
fi

if ! $refresh; then
  install -m 600 "$config" "$dir/config.json"
  install -m 644 /dev/stdin "/etc/systemd/system/$unit" <<'UNIT'
[Unit]
Description=Cloud Agents Proxmox worker
After=network-online.target pve-cluster.service pve-guests.service
Wants=network-online.target

[Service]
ExecStart=/var/lib/cloud-agents-proxmox/current/node /var/lib/cloud-agents-proxmox/current/ops/proxmox.ts
Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin
UMask=0077
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable "$unit"
fi

if [[ -d $dir/current ]]; then mv -T "$dir/current" "$stage/previous"; fi
mv -T "$stage/source" "$dir/current"
systemctl restart "$unit"
systemctl is-active "$unit"
printf '%s\n' "$relay"
