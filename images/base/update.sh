#!/bin/bash
# Install only runner code and dependencies. Keep the real runner offline.
set -euo pipefail
action=$1 key=$2
[[ $key =~ ^[a-f0-9-]{36}$ ]]
app=/opt/cloud-agents
updates=/opt/cloud-agents-update
work="$updates/$key"
unit=/etc/systemd/system/cloud-runner.service
systemctl stop cloud-runner.service
listening=$(ss -xHl src /var/lib/cloud-link/client.sock)
[[ -z $listening ]]

case $action in
  prepare)
    if [[ ! -d $work ]]; then
      rm -rf -- "$updates"
      install -d -m 700 "$updates" "$work"
    fi
    rm -rf -- "$work/new"
    install -d -m 755 "$work/new"
    ;;
  stage)
    if [[ ! -d $work/previous || ! -d $app ]]; then
      chmod -R a+rX "$work/new"
      (cd "$work/new/apps/runner"; umask 022; npm ci --ignore-scripts --no-fund --no-audit)
      if [[ ! -d $work/previous ]]; then
        cp -- "$unit" "$work/cloud-runner.service"
        mv -T -- "$app" "$work/previous"
      fi
      mv -T -- "$work/new" "$app"
    fi
    install -m 644 "$app/images/base/cloud-runner.service" "$unit"
    systemctl daemon-reload
    systemd-analyze verify "$unit"
    test -x /usr/local/bin/cloud-agent-tools
    health=$(mktemp -d)
    trap 'rm -rf -- "$health"' EXIT
    chown cloud-runner:cloud-runner "$health"
    cd "$app/apps/runner"
    /usr/local/bin/node --check server.ts
    sudo -n -u cloud-runner -- env HOME="$health" timeout 60s /usr/local/bin/node --input-type=module -e '
      import { openSession } from "./session.ts";
      let view;
      const session = await openSession(":memory:", next => { view = next; }, undefined, true, { name: "Update check", instructions: "" });
      try {
        if (!view) throw new Error("Runner could not open a session");
      } finally {
        await session.close();
      }
    '
    rm -rf -- "$work/new"
    ;;
  rollback)
    if [[ -d $work/previous ]]; then
      if [[ -d $app ]]; then mv -T -- "$app" "$work/discard"; fi
      mv -T -- "$work/previous" "$app"
    fi
    if [[ -f $work/cloud-runner.service ]]; then
      install -m 644 "$work/cloud-runner.service" "$unit"
      systemctl daemon-reload
      systemd-analyze verify "$unit"
      test -x /usr/local/bin/cloud-agent-tools
    fi
    rm -rf -- "$work"
    ;;
  *) exit 1 ;;
esac
