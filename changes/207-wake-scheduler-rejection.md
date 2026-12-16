---
section: fixed
---

- **A failing wake no longer stops the server.** When a wake's timer callback throws outside the wake delivery itself (a loop-guard check, a callback, counting the wake or re-arming), the failure is logged and that wake is dropped instead of becoming an unhandled rejection that could end every session.
