# Best practices

Optional workflow ideas. Adapt them to your project and the access you want to give each agent

## Keep a VM for ongoing work

Use a persistent cloud VM for a project or an ongoing responsibility. The workspace, credentials and one shared conversation stay with the agent. Open the same conversation in a paired phone browser to give direction or check progress

Treat access to an agent as full administrator access to its VM. People with access can use its credentials and signed-in CLIs. Give shared tools such as `gh` only the access that everyone using the agent needs. For example, use a repository-scoped credential instead of a personal account. Use separate VMs for different trust groups

## Give direction and verify the result

Speak naturally with [voice input](../README.md#voice). Describe what you want, why it matters and how you will know it works. For example: “Make it easier to retry a failed order on a phone. Keep the cart intact, and show me the retry from failure to success”

If useful, keep project context in `docs/PRODUCT.md` for users and goals, `docs/DESIGN.md` for design decisions and conventions, and `docs/SECURITY.md` for trust boundaries and sensitive data

Ask the agent to run independent tasks in parallel with temporary subagents and give each subagent clear file ownership. They share the VM and workspace. After integration, ask a fresh subagent or a separate agent to review the diff and run its own checks. For a different perspective, choose a reviewer from another model family

Test the real project flow on the revision you plan to ship. For the order example, start the test backend, trigger a failed payment with synthetic data, retry in the browser or mobile app, and confirm exactly one order exists. Record the revision, the result and any gaps. If your project has a private validation site, post screenshots and short browser or mobile recordings there, not in Git

## Give automations a clear job

Use [automations](../README.md#turn-controls-and-automations) for responsibilities you want an agent to own over time. Pick a schedule or webhook and say what it can change and what needs your review. For example:

- On CI failure, inspect the logs, reproduce the failure and distinguish a flaky test from a regression
- Weekly, identify dead code and outdated dependencies, then propose small changes with checks
- Nightly, measure a key flow against its performance baseline and report regressions with evidence
