#!/bin/bash
# Install the Git archive from stdin as the Linux web service user.
set -euo pipefail
umask 077
export PATH="$HOME/.local/bin:$PATH"

revision=$1
[[ $revision =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || { echo 'Expected a full Git revision' >&2; exit 1; }
base=$HOME/.local/share/cloud-agents-client
current=$base/current
target=$base/runtime
installed=$target
mkdir -p -- "$base"
if [[ -L $current ]]; then
  installed=$(realpath -- "$current")
elif [[ -e $current ]]; then
  echo "$current must be a symbolic link" >&2
  exit 1
fi
if [[ -e $target && ( -e $target/.git || ! -f $target/apps/client/package-lock.json ) ]]; then
  echo "Refusing to replace $target: not a deployed web tree" >&2
  exit 1
fi

stage=$(mktemp -d -- "$target.deploy.XXXXXXXX")
cleanup() {
  if [[ -d $stage/previous ]]; then
    printf 'Previous web source: %s\n' "$stage/previous" >&2
  else
    rm -rf -- "$stage"
  fi
}
trap cleanup EXIT
source=$stage/source
mkdir -- "$source"
tar --no-same-owner --no-same-permissions -xf - -C "$source"
[[ -f $source/apps/runner/broker.ts && -f $source/ops/relay-key.ts ]] ||
  { echo 'The deployment archive is missing the broker entry point or relay key tool' >&2; exit 1; }
MISE_TRUSTED_CONFIG_PATHS="$source" timeout 300 mise -C "$source" install node </dev/null
changed=yes
if [[ -d $target/apps/client/node_modules && -d $target/apps/runner/node_modules && -f $target/apps/runner/broker.ts &&
      -f $target/ops/relay-key.ts && -f $target/packages/protocol/REVISION && $(<"$target/packages/protocol/REVISION") == "$revision" ]]; then
  source=$target
  changed=no
else
  printf '%s\n' "$revision" > "$source/packages/protocol/REVISION"
  for app in apps/client apps/runner; do
    if [[ -d $installed/$app/node_modules ]] && cmp -s -- "$installed/$app/package-lock.json" "$source/$app/package-lock.json"; then
      cp -a --reflink=auto -- "$installed/$app/node_modules" "$source/$app/"
    else
      flags=()
      if [[ $app == apps/runner ]]; then flags+=(--ignore-scripts); fi
      MISE_TRUSTED_CONFIG_PATHS="$source" timeout 300 mise -C "$source" exec -- npm ci --prefix "$app" --no-audit --no-fund "${flags[@]}" </dev/null
    fi
  done
fi
node=$(MISE_TRUSTED_CONFIG_PATHS="$source" mise -C "$source" exec -- node -p 'process.execPath')
if [[ $source != "$target" ]]; then
  if [[ -d $target ]]; then mv -T -- "$target" "$stage/previous"; fi
  mv -T -- "$source" "$target"
fi
if [[ ! -L $current || $target != "$installed" ]]; then
  ln -s -- "$target" "$stage/current"
  mv -fT -- "$stage/current" "$current"
  changed=yes
fi
bash "$target/ops/enable-web.sh" "$node" "$changed"

check_health() {
  local service=$1 socket=${2:-}
  if ! timeout 35 "$node" --input-type=module -e '
    import { get } from "node:http";
    import { json } from "node:stream/consumers";
    import { setTimeout as delay } from "node:timers/promises";
    const [revision, socket] = process.argv.slice(1);
    const address = socket ? { socketPath: socket } : { hostname: "127.0.0.1", port: 4312 };
    while (true) {
      try {
        const healthy = await new Promise((resolve, reject) => {
          get({ ...address, path: "/health", signal: AbortSignal.timeout(1000) }, response => {
            resolve(json(response).then(body => response.statusCode === 200 && body.revision === revision));
          }).once("error", reject);
        });
        if (healthy) break;
      } catch {} // The service might still be starting.
      await delay(1000);
    }
  ' -- "$revision" "$socket"; then
    echo "$service health did not report revision $revision" >&2
    exit 1
  fi
}
check_health Web
check_health Broker "$HOME/.local/state/cloud-agents-client/broker.sock"
rm -rf -- "$stage/previous"
