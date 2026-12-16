---
section: fixed
---

- **A PM that cannot start no longer leaves its project without a manager.** When the orchestrator's or a PM's session failed before its first turn on its provider (the CLI is missing or too old, it is signed out, it is turned off), the next message or wake reused the same dead session on the same provider. It now moves the role to another ready provider, taking the messages that waited with it. When no provider can take it, one inbox item per failing provider names it and what to fix (sign in, update the CLI, turn it on), instead of raising one on every wake.
