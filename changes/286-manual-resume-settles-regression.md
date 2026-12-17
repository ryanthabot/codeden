---
section: fixed
---

- **A manual resume no longer leaves a regression's inbox item open.** When a person resumed the loop by hand while a regression's revert had never merged (it was closed or failed), the regression's inbox item stayed open forever. Resuming now resolves it, saying the revert didn't merge and the merge stands, and still sends work whose revert did merge back to its builder.