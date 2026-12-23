#!/bin/bash
# Run from the trusted Linux checkout. Only fast-forward the configured branch.
set -euo pipefail

clean() {
  local status
  status=$(git status --porcelain)
  if [[ -n $status ]]; then
    echo 'Commit or move checkout changes before upgrading.' >&2
    exit 1
  fi
}

clean
git pull --ff-only --no-rebase
clean
head=$(git rev-parse HEAD)
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
git archive "$head" | tar -xf - -C "$stage"
(
  cd "$stage"
  export MISE_TRUSTED_CONFIG_PATHS="$stage"
  node ops/upgrade-tools.ts
  mise install node
  node_dir=$(mise where node)
  export PATH="$node_dir/bin:$PATH"
  node ops/upgrade-packages.ts
  for file in ops/*.sh images/base/*.sh; do bash -n "$file"; done
  node --experimental-vm-modules --disable-warning=ExperimentalWarning --input-type=module - \
    apps/{runner,client,client/public}/*.ts packages/protocol/*.ts ops/*.ts <<'NODE'
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { SourceTextModule } from 'node:vm';
for (const path of process.argv.slice(2)) {
  new SourceTextModule(stripTypeScriptTypes(readFileSync(path, 'utf8')), { identifier: path });
}
NODE
  for app in apps/runner apps/client; do
    npm ci --prefix "$app" --ignore-scripts --no-audit --no-fund
  done
  HOME="$PWD" node --input-type=module -e 'import "./apps/runner/session.ts"'
)

clean
[[ $(git rev-parse HEAD) == "$head" ]] || { echo 'Checkout changed during upgrade.' >&2; exit 1; }
pins=(mise.toml images/base/{upgrade,install-tools,install-gh,install-browser}.sh apps/{runner,client}/package{,-lock}.json)
for file in "${pins[@]}"; do
  if ! cmp -s "$stage/$file" "$file"; then cp "$stage/$file" "$file"; fi
done
if ! git diff --quiet -- "${pins[@]}"; then
  git diff --check -- "${pins[@]}"
  git commit --only -m 'chore: refresh Cloud Agents dependencies and tool pins' -- "${pins[@]}"
fi
mise exec -- node ops/deploy.ts upgrade
