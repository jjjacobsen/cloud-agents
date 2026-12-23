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
MISE_TRUSTED_CONFIG_PATHS="$source" timeout 300 mise -C "$source" install node </dev/null
changed=yes
if [[ -d $target/apps/client/node_modules && -f $target/packages/protocol/REVISION && $(<"$target/packages/protocol/REVISION") == "$revision" ]]; then
  source=$target
  changed=no
else
  printf '%s\n' "$revision" > "$source/packages/protocol/REVISION"
  if [[ -d $installed/apps/client/node_modules ]] && cmp -s -- "$installed/apps/client/package-lock.json" "$source/apps/client/package-lock.json"; then
    cp -a --reflink=auto -- "$installed/apps/client/node_modules" "$source/apps/client/"
  else
    MISE_TRUSTED_CONFIG_PATHS="$source" timeout 300 mise -C "$source" exec -- npm ci --prefix apps/client --no-audit --no-fund </dev/null
  fi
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

if ! timeout 35 "$node" --input-type=module -e '
  import { setTimeout as delay } from "node:timers/promises";
  const revision = process.argv[1];
  while (true) {
    try {
      const response = await fetch("http://127.0.0.1:4312/health", {
        redirect: "error", signal: AbortSignal.timeout(1000),
      });
      if (response.ok && (await response.json()).revision === revision) break;
    } catch {} // The service might still be starting.
    await delay(1000);
  }
' -- "$revision"; then
  echo "Web health did not report revision $revision" >&2
  exit 1
fi
rm -rf -- "$stage/previous"
