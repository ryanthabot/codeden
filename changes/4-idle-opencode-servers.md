---
section: fixed
---

- **Idle OpenCode sessions no longer keep their server running.** After five idle minutes a session's `opencode serve` closes (never during a turn, an open approval or question, or a background shell); the next message starts a new server and resumes the same conversation, model and permissions, so many idle sessions stop costing hundreds of MB each.
