# Conversations, threads and automations

## Main chat and fresh context

Each agent has one shared main chat. The VM keeps accepted prompts and history across browser disconnects and runner restarts. You cannot send new prompts while the agent is offline. If a restart interrupts an external action, check its result before trying again. A saved prompt does not guarantee an action ran exactly once

**Compacting…** means the agent is summarizing older context so it can keep working. It does not delete the transcript. Select **Load earlier messages** to read it. Put lasting rules in agent instructions or project files instead of relying on the summary

For a fresh context, open the main chat and select **+ → New thread**. The first accepted prompt creates and names the thread. Reopen it from **+ → Agent settings → Threads**. Select **Back to agent** to return to main chat. The main model does not see the thread transcript. Threads are shared, not private, and use the same queue, VM, instructions, files and credentials. Use a separate agent for a different audience or trust boundary

The agent can delegate independent tasks in parallel to temporary subagents when using a real model. Each subagent starts with fresh context, shares VM access but cannot delegate, install skills through the app or use main-chat-only tools, and returns a short result to the calling agent. Expand a **Subagent** card to see its task, activity and result. A subagent is not a separate agent or a new thread

## Turn controls and targets

- Send a follow-up during a turn to queue it. Expand **Queue** above the composer to see pending prompts. Select **Cancel** next to a prompt to remove it before it starts
- With an empty composer, **Send** changes to **Stop** while a turn is active in that chat. **Stop** cancels the current turn, not queued prompts. It does not undo completed tool actions
- For the next message, open **+ → Target and handoff**. Choose **Time** (1 to 10,080 minutes) or **Tokens** (1 to 100,000,000), enter a whole number and select **Apply**. You can add a **Final prompt** of up to 8,000 characters to describe the final result, with or without a target. Targets guide work and can be exceeded. They are not spending limits. The agent can finish early if done or blocked
- The turn receipt shows elapsed time from the start of execution, including interruptions. Tokens include the agent, subagents and compaction: input, output and cache writes. Cache reads appear separately and do not count toward the token target

## Handoffs to another agent

From main chat, select **+ → Target and handoff → Hand off to agent**, pick a recipient and select **Apply**. Describe what to pass on in your prompt. Your paired browser needs access to both agents. The agent sends the request with its handoff tool. It does not wait in the same turn for a reply

Each exchange allows up to five requests and five replies, one message of up to 4,000 characters per turn. It ends when the work is done or the limit is reached. People with access to either chat see the exchanged text, not the other chat's history. Do not send secrets or transcripts. Undelivered messages wait for an offline recipient. Revoking access blocks future delivery, not work a VM already accepted

## Automations

1. Select **+ → New automation** for the current agent, or **Settings → Automations → New automation** to choose one. Enter a name and prompt. Members can manage automations and rotate webhook secrets for their assigned agents
2. Choose **Schedule** for recurring work in the selected time zone, **Once** for a date and time in your browser's local time zone, or **Webhook** for an external event
3. Choose notifications and optional turn targets, then select **Save automation**. Runs use main chat by default. Select **Create thread with fresh context** for a separate thread on each run. To read or continue a run, open its card in main chat or use **Thread history** on the automation

Use **Run now** to start an extra run or **Run once now** to replace a one-time occurrence. Missed scheduled occurrences combine into one pending turn. An offline agent starts pending work after it reconnects. **Disable** discards undelivered jobs but does not cancel one already accepted by the VM

You can also ask the agent in main chat to list, create, edit or delete its own automations, or append or replace its own instructions. Use trusted input. Only a direct main chat turn grants these tools, with or without a target. Handoffs, threads, automation runs and subagents do not get them. The grant ends with the turn, a runner disconnect or after 24 hours

### Webhooks

After saving in Settings, copy the URL and the secret shown once. The sender must be able to reach the webhook URL. Send a JSON `POST` of at most 128 KiB with `Content-Type: application/json`, `Authorization: Bearer SECRET` and a unique `Idempotency-Key` per event. Reuse the key on retries. For GitHub, choose `application/json` and enter the saved secret in **Secret**. GitHub sends its signature and delivery ID. If the agent created the webhook or you lost the secret, use **Rotate secret** in Settings and update the sender. The old secret stops working

Use only trusted senders. Event data goes to the model and shared conversation. It is data, not instructions or permission to act. Automation settings, webhook secrets and pending deliveries are stored outside VM backups

## Notifications

In **Settings → Notifications**, select **Enable browser alerts**, allow notifications and select **Send test alert**. Enable alerts for each paired browser and site address. Sound and alerts without push need an open page. On iOS 16.4 or later, in Safari select **Share → Add to Home Screen**. Open the Home Screen app and pair if prompted, then enable alerts

When a user requests alert changes in main chat, use `create_automation` or `update_automation`. Set `notification` to `off`, `agent` or `always` and put alert criteria in the automation prompt

Automation alerts default to **Off**. For **When the agent decides**, put the alert condition in the prompt, for example: “Check for new releases nightly at 9 PM Eastern. Notify me only if there are new ones. Include the count.” Without a condition, the agent should alert only if the result needs attention. **Every run** sends a standard completion alert or a custom one. During an eligible run, the agent can set one custom message with `notify_user`. It must not bypass the selected mode or include secrets

The push service receives no chat content. When the browser can reach the web host, alerts can show the agent name and custom message on the lock screen of subscribed devices with agent access
