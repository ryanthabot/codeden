---
section: fixed
---

- **A dead provider endpoint fails over instead of retrying forever.** When the upstream endpoint is unavailable (`server_error: Upstream request failed: Endpoint is unavailable.`), CodeDen stops OpenCode's endless retries of the same model after a few attempts, marks the turn `provider_unavailable`, and moves the work to the next configured model or provider, as it does at a usage limit. The chat and the inbox say which model failed, that its endpoint was unavailable, and what it switched to (or why it could not switch). Agent sessions keep their bounded automatic retries with backoff; PM and orchestrator sessions switch or stop with a visible reason.
