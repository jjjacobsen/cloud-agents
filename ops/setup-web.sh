#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { printf '%s\n' "$*" >&2; exit 1; }

[[ $OSTYPE == linux* ]] || fail 'Web setup requires Linux with systemd.'
(( EUID != 0 )) || fail 'Run setup as the non-root account that will own the web service.'
for tool in git mise systemctl loginctl; do
  command -v "$tool" >/dev/null || fail "Web setup requires $tool."
done
systemctl --user --no-ask-password show-environment >/dev/null ||
  fail 'No systemd user session. Log in directly as the web service account and try again.'

user=$(id -un)
linger=$(loginctl show-user "$user" -p Linger --value)
if [[ $linger != yes ]]; then
  loginctl --no-ask-password enable-linger "$user" ||
    fail "Ask the host administrator to run 'loginctl enable-linger $user', then rerun setup."
fi

revision=$(git rev-parse HEAD)
deploy=$(git show "$revision:ops/deploy-web.sh")
git archive "$revision" -- apps/client apps/runner packages/protocol ops mise.toml |
  bash -c "$deploy" -- "$revision"

printf '\n%s\n' \
  'Browser access through SSH: ssh -NT -L 127.0.0.1:4310:127.0.0.1:4310 WEB_HOST' \
  'Then open http://127.0.0.1:4310 on the browser device.' \
  'For direct access, use a private HTTPS reverse proxy to http://127.0.0.1:4312.' \
  'Preserve the Host header and allow WebSocket upgrades. Never expose port 4310.' \
  'Pair at the URL you will use. Browser credentials do not transfer between hosts.' \
  'To enable the broker for configured VM hosts, run mise run update from the operator checkout.' \
  'For manual setup, use HOST_ID and PUBLIC_KEY from the cloud-agents-relay-key line:' \
  '  mise exec -- node ~/.local/share/cloud-agents-client/current/ops/relay-key.ts trust HOST_ID PUBLIC_KEY'

admin=$(mise exec -- node --input-type=module -e '
  import { existsSync } from "node:fs";
  import { homedir } from "node:os";
  import { join } from "node:path";
  import { DatabaseSync } from "node:sqlite";
  const path = join(homedir(), ".local/state/cloud-agents-client/auth.sqlite");
  const db = existsSync(path) ? new DatabaseSync(path, { readOnly: true, timeout: 1000 }) : null;
  console.log(db?.prepare("SELECT 1 FROM devices WHERE admin = 1 LIMIT 1").get() ? "yes" : "no");
')
if [[ $admin == no ]]; then
  printf '\n%s\n' \
    'No admin device is paired. To create a one-time code, run as this user from the checkout:' \
    '  mise exec -- node ~/.local/share/cloud-agents-client/current/apps/client/auth.ts bootstrap' \
    'Keep the code private and enter it with a device name within 10 minutes.'
fi
