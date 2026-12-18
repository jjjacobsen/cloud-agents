# ARM64 development VM

Use Lima 2.3 on Apple silicon. Start the web client separately. Keep it on loopback. Anyone who can submit prompts can execute commands as `agent` in the VM, including commands with network access

From the repository root on the VM host, create a fresh instance:

```sh
limactl start --tty=false --name=atlas images/base/lima.yaml
vm() { ssh -F "$HOME/.lima/atlas/ssh.config" lima-atlas "$@"; }
vm sudo mkdir -p /opt/cloud-agents
tar --exclude=node_modules -cf - apps/runner packages/protocol images/base | vm sudo tar --no-same-owner -xf - -C /opt/cloud-agents
vm sudo bash /opt/cloud-agents/images/base/provision.sh
```

The VM name sets the agent ID. Use lowercase letters, digits and single hyphens, up to 32 characters. To add a second agent, repeat these steps with a new name in place of `atlas`. Use the same web tunnel and a separate socket forward per VM. Do not clone a configured VM or share credentials

Without a model selection, the VM serves the counter demo. Start the runner and [connect a model](../README.md#connect-a-model) in the browser. For manual setup instead, log in as the runner, not the Lima administrator or the tool user:

```sh
ssh -t -F ~/.lima/atlas/ssh.config lima-atlas 'cd /opt/cloud-agents/apps/runner && sudo -Hu cloud-runner node login.ts openai-codex gpt-6.3-astra'
```

If the runner is already active, run `vm sudo systemctl restart cloud-runner` after login. The real conversation starts separately from the demo

For API keys use the [same configuration files](../README.md#connect-a-model) under `/home/cloud-runner`. Keep the runner home private. Tool commands run as `agent` in `/home/agent/workspace`, not as the runner

## Start or reconnect

Keep the web tunnel open on the VM host:

```sh
ssh -NT -L 127.0.0.1:4311:127.0.0.1:4310 WEB_HOST
```

In another terminal, forward the tunnel into a private Unix socket. Run this only when the previous forward is gone. Keep this SSH connection open:

```sh
ssh -F ~/.lima/atlas/ssh.config -S none -o ExitOnForwardFailure=yes \
  -R /var/lib/cloud-link/client.sock:127.0.0.1:4311 lima-atlas \
  'chmod 660 /var/lib/cloud-link/client.sock && sudo systemctl start cloud-runner && exec sleep infinity'
```

After a dropped tunnel, remove the stale socket with `vm unlink /var/lib/cloud-link/client.sock` before reconnecting. The guest service retries automatically. VM startup and tunnel restoration after host reboot are manual
