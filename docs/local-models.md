# Local chat models

1. Open **Agents → your agent → Models → Advanced**. Members use **Settings → Models → your agent → Advanced**
2. Enter an OpenAI-compatible base URL, for example `http://inference.example.test:8000/v1`. Enter an API key if required
3. Select **Save endpoint** to discover models. If discovery is unavailable, enter a **Model ID** before you save. This skips discovery and does not test the connection. Then select **Local OpenAI-compatible** and a model for the orchestrator or subagents. Save the model choices separately

The runner calls `GET /models` and sends chat to `POST /chat/completions` under that base URL. Use an endpoint the agent VM can reach and that you trust with the conversation. Host network restrictions still apply. Managed KVM blocks private and VPN destinations. Prefer HTTPS. HTTP does not encrypt the key or chat. Redirects are not followed

Choose a model that supports streaming chat and tool calls. For [vLLM](https://docs.vllm.ai/en/stable/cli/serve/), configure automatic tool choice and a tool-call parser for the model. This connection is for text chat, not vision, image generation or classifiers

Discovery uses the model's reported context length when available. If it is missing, the fallback is 32,768 tokens. Set **Fallback context length** to match the server limit if needed

Leave the model ID blank and click **Save endpoint** again to refresh the local model list. A blank key keeps the saved key only for the same base URL. Use **Clear saved key** to switch to keyless access. The runner stores the connection, key and last successful model list on the VM. The browser does not receive the saved key

Change or remove the connection while the agent is idle. **Remove endpoint** deletes the connection and key. Refresh, replacement and removal do not overwrite saved model choices. If a selected model is no longer listed, select an available model before sending another prompt
