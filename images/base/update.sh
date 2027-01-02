#!/bin/bash
# Apply a guest source archive. The web client must block work.
set -euo pipefail
export PATH=/usr/local/bin:$PATH
action=$1 stage=$2
source_dir=$stage/source
app=/opt/cloud-agents
unit=/etc/systemd/system/cloud-runner.service
service=cloud-runner.service
runner=$source_dir/apps/runner
installed=$app/apps/runner
failure_stage=check-guest
recover_runner=false

finish() {
  local status=$?
  if [[ $recover_runner == true ]]; then
    systemctl start --no-block "$service" >&2 || :
  fi
  if (( status != 0 )); then
    printf '\ncloud-agents-maintenance-failed: %s\n' "$failure_stage" >&2
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 143' TERM

check_idle() {
  local id status
  failure_stage=check-idle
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
    failure_stage=busy
    echo 'Guest has active work. Wait for it to finish.' >&2
  else
    echo 'Could not check guest work. Runner update was not applied.' >&2
  fi
  return 1
}

prepare_update() {
  local file modules=$installed/node_modules
  failure_stage=validate-runner
  chmod -R a+rX "$source_dir"
  for file in "$runner/"*.ts "$source_dir/packages/protocol/"*.ts; do
    "$node_bin/node" --check "$file"
  done
  systemd-analyze verify "$source_dir/images/base/$service"
  failure_stage='runner-dependencies'
  if ! cmp -s "$runner/package-lock.json" "$installed/package-lock.json" ||
    ! cmp -s "$runner/package.json" "$installed/package.json" ||
    [[ ! /usr/local/bin/node -ef $node_bin/node || ! -f $modules/.package-lock.json || ! -x $modules/$tool ]]; then
    (cd "$runner"; PATH="$node_bin:$PATH" timeout -k 10s 5m npm ci --ignore-scripts --no-fund --no-audit)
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
  # Copying over the installation leaves retired runner modules behind.
  local file
  for file in "$installed/"*.ts; do
    if [[ ! -e $runner/${file##*/} ]]; then rm -f -- "$file"; fi
  done
  ln -sfnT "$installed/node_modules/$tool" /usr/local/bin/cloud-agent-tools
  test -x /usr/local/bin/cloud-agent-tools
  install -m 644 "$source_dir/images/base/$service" "$unit"
  activate_runtime
  systemctl daemon-reload
}

[[ $action == update || $action == upgrade ]]
base=$source_dir/images/base
# shellcheck source=images/base/upgrade.sh
source "$base/upgrade.sh"
# shellcheck source=images/base/agent-docs.sh
source "$base/agent-docs.sh"
check_guest
tool=$(pi_env)
check_idle

failure_stage=runtime
prepare_runtime "$action" >&2
prepare_update >&2

# Work can start while the runtime or dependencies are staged.
check_idle
failure_stage=stop-runner
recover_runner=true
systemctl stop "$service" >&2
if [[ $action == upgrade ]]; then
  failure_stage=apt
  maintain_packages upgrade >&2
  failure_stage=snap
  maintain_chromium upgrade >&2
  failure_stage=tools
  PATH="$node_bin:$PATH" install_shared_tools "$base" >&2
  if [[ -x /usr/local/bin/bubbleterm ]] && grep -Iq bubbleterm-relay /usr/local/bin/bubbleterm; then
    install -m 755 "$base/bubbleterm" /usr/local/bin/bubbleterm
  fi
fi
failure_stage=apply-runner
apply_update >&2
failure_stage=agent-docs
sync_agent_docs "$source_dir/docs/agent" "$app" >&2

failure_stage=restart-runner
listening=$(ss -xHl src /var/lib/cloud-link/client.sock)
if [[ -n $listening ]]; then
  timeout -k 5s 60s systemctl restart "$service" >&2
  sleep 1
  systemctl is-active --quiet "$service"
else
  systemctl restart --no-block "$service" >&2
fi
recover_runner=false
if [[ $action == upgrade && -e /run/reboot-required ]]; then
  echo 'reboot-required'
fi
