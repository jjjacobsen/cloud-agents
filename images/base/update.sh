#!/bin/bash
# Apply an archive from the installed Mac host. The web client must block work.
set -euo pipefail
export PATH=/usr/local/bin:$PATH
action=$1 stage=$2
source_dir=$stage/source
app=/opt/cloud-agents
unit=/etc/systemd/system/cloud-runner.service
service=cloud-runner.service
runner=$source_dir/apps/runner
installed=$app/apps/runner
tool=@earendil-works/pi-env/bin/pi-env-linux-arm64/pi-env

check_idle() {
  local id status
  id=$(hostname)
  # Match server.ts. Ignore conversation files left under another VM's name.
  if timeout -k 5s 10s runuser -u cloud-runner -- node --input-type=module - "${id#lima-}" 2>/dev/null <<'NODE'
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const id = process.argv[2];
for (const name of [id, `${id}-real`]) {
  const path = `/home/cloud-runner/.local/state/cloud-agents/${name}.sqlite`;
  if (!existsSync(path)) continue;
  const db = new DatabaseSync(path, { readOnly: true });
  const busy = db.prepare("SELECT 1 FROM tasks WHERE status <> 'terminal' LIMIT 1").get();
  db.close();
  if (busy) process.exit(3);
}
NODE
  then
    return
  else
    status=$?
  fi
  if [[ $status == 3 ]]; then
    echo 'Guest has active work. Wait for it to finish.' >&2
  else
    echo 'Could not check guest work. No maintenance was applied.' >&2
  fi
  return 1
}

prepare_update() {
  local file modules=$installed/node_modules
  for file in "$runner/"*.ts "$source_dir/packages/protocol/"*.ts; do
    node --check "$file"
  done
  systemd-analyze verify "$source_dir/images/base/$service"
  if ! cmp -s "$runner/package-lock.json" "$installed/package-lock.json" ||
    [[ ! -f $modules/.package-lock.json || ! -x $modules/$tool ]]; then
    (cd "$runner"; timeout -k 10s 5m npm ci --ignore-scripts --no-fund --no-audit)
    modules=$runner/node_modules
  fi
  test -x "$modules/$tool"
}

apply_update() {
  if [[ -d $runner/node_modules ]]; then
    if [[ -d $installed/node_modules ]]; then
      mv -T -- "$installed/node_modules" "$stage/previous-node_modules"
    fi
    mv -T -- "$runner/node_modules" "$installed/node_modules"
  fi
  cp -a -- "$source_dir/apps" "$source_dir/packages" "$source_dir/images" "$app/"
  test -x /usr/local/bin/cloud-agent-tools
  install -m 644 "$source_dir/images/base/$service" "$unit"
  systemctl daemon-reload
}

chmod -R a+rX "$source_dir"
case $action in
  update) prepare_update >&2 ;;
  upgrade)
    # shellcheck source=images/base/upgrade.sh
    source "$source_dir/images/base/upgrade.sh"
    ;;
  *) exit 1 ;;
esac

check_idle
systemctl stop "$service"
trap 'systemctl start --no-block "$service"' EXIT
case $action in
  update) apply_update >&2 ;;
  upgrade) upgrade_guest "$source_dir/images/base" >&2 ;;
esac

listening=$(ss -xHl src /var/lib/cloud-link/client.sock)
if [[ -n $listening ]]; then
  timeout -k 5s 60s systemctl restart "$service"
  sleep 1
  systemctl is-active --quiet "$service"
else
  systemctl restart --no-block "$service"
fi
trap - EXIT
if [[ $action == upgrade && -e /run/reboot-required ]]; then
  echo 'reboot-required'
fi
