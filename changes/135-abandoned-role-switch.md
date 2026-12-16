---
section: fixed
---

- **An abandoned role switch stops the session it started.** When a provider switch for the orchestrator or a PM is abandoned right after it started the new session, that session is now stopped on the runner instead of only being archived, so its provider process no longer keeps running with no role pointing at it. Messages that queued on it meanwhile go back to the role's restored session.
