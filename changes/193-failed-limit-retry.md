---
section: fixed
---

- **A failed retry at a usage limit no longer stops the server.** When every model is limited and the retry at the reset fails (the runner is away or draining, or a provider refuses the model), the failure is logged instead of becoming an unhandled rejection that could end every session.
