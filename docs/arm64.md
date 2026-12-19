# ARM64 development VM

Use Lima 2.3 on Apple silicon. Start the web client separately. Keep it on loopback. Anyone who can submit prompts can execute commands as `agent` in the VM, including commands with network access

## Register a VM host

On the Mac, sign in as the Lima owner. Use Node 24 from mise and verify `ssh -o BatchMode=yes WEB_HOST true` works. From a trusted copy of the release, run:

```sh
bash ops/enable-mac.sh WEB_HOST --host build-mac
```

Replace `build-mac` with a unique lowercase host ID. Append existing VM names if they also need supervised tunnels. The script copies the runner and VM template into the user's private application directory and starts a provisioning worker at login. Rerun it to refresh the template

From **Settings → Agents → New agent**, choose a name and an online host. Each request creates a fresh VM with its own persistent disk. Configure the model and optional Git workspace after it connects. A failed VM stays on the Mac for inspection with `limactl list`. No VM is automatically deleted or reused

## Manual creation

From the repository root on the VM host, create a fresh instance:

```sh
limactl start --tty=false --name=atlas images/base/lima.yaml
vm() { ssh -F "$HOME/.lima/atlas/ssh.config" lima-atlas "$@"; }
vm sudo mkdir -p /opt/cloud-agents
tar --exclude=node_modules -cf - apps/runner packages/protocol images/base | vm sudo tar --no-same-owner -xf - -C /opt/cloud-agents
vm sudo bash /opt/cloud-agents/images/base/provision.sh
```

The VM name sets the agent ID. Use lowercase letters, digits and single hyphens, up to 32 characters. To add a second agent, repeat these steps with a new name in place of `atlas`. Use the same web tunnel and a separate socket forward per VM. Do not clone a configured VM or share credentials

Provisioning enables the runner at boot. Without a model selection, the VM serves the counter demo. [Connect a model](../README.md#connect-a-model) in the browser. For manual setup instead, log in as the runner, not the Lima administrator or the tool user:

```sh
ssh -t -F ~/.lima/atlas/ssh.config lima-atlas 'cd /opt/cloud-agents/apps/runner && sudo -Hu cloud-runner node login.ts openai-codex gpt-6.3-astra'
```

If the runner is already active, run `vm sudo systemctl restart cloud-runner` after login. The real conversation starts separately from the demo

For API keys use the [same configuration files](../README.md#connect-a-model) under `/home/cloud-runner`. Keep the runner home private. Tool commands run as `agent` in `/home/agent/workspace`, not as the runner

## Automatic startup

On the Linux web host, run `bash ops/enable-web.sh` from the checkout instead of starting the web client manually. Enable lingering once with `loginctl enable-linger "$USER"` so the user service starts without login. Rerun the script if the checkout or mise Node path changes

On the Mac, sign in as the Lima owner. Verify `ssh -o BatchMode=yes WEB_HOST true` works without a password. Stop manual Cloud Agents forwards, then run:

```sh
bash ops/enable-mac.sh WEB_HOST atlas nova
```

List only existing VMs. Lima starts them at macOS login. FileVault still requires an unlock after a cold boot. Each guest starts its runner at boot. For older guests, run `vm sudo systemctl enable --now cloud-runner` once per VM

LaunchAgents keep the shared loopback tunnel and each VM's private socket forward open. They retry when SSH or the network drops. The runner reconnects without restarting its conversation

Check `systemctl --user status cloud-agents-client` on the web host and `vm systemctl status cloud-runner` in the guest. On the Mac, use `limactl list` and `launchctl print gui/$(id -u)/local.cloud-agents.web`. Replace `web` with `link.atlas` to check one VM tunnel
