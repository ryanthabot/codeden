---
section: added
---

- Factory decisions recorded through `factory_record_decision` now carry a structured `InboxDecision` (question, recommendation, 0-3 options) and the session's issue, and are answerable in place in the inbox.
- The inbox groups repeated factory questions across projects into one card, with up to three answer buttons (union across repeats), a free-text reply, and a repeat count; answers are queued to each item's own session.
- Decision notes needing nothing render collapsed with "Clear all"; recording the same normalized question again in a project raises no second item and an answered question is reported as settled.
- A newer non-CodeDen owner comment on an issue or PR now blocks the merge (escalating) until a person looks.
- Open decision notes close themselves when their issue closes, on sync and at startup.