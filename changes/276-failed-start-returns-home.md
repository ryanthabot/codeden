---
section: fixed
---

- **A role moved off a provider that failed to start returns to it once it works again.** The move away gave the fallback no return time, so the orchestrator or PM stayed on it until its provider setting was changed. The fallback now carries a probe time (half an hour, as the factory backs off a provider that failed to start) and the role's next use after it tries its own provider again; if that start still fails, it moves off again, with the messages that were waiting, instead of retrying on every use.
