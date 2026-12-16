---
section: fixed
---

- **An abandoned provider switch no longer continues the failed turn.** When a usage-limit switch takes too long, the automatic retry continues the failed turn after two minutes; the switch now stops there instead of later moving the role to another provider and sending the turn's message a second time. A role session it had already retired is put back.
