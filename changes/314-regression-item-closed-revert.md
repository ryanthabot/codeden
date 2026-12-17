---
section: fixed
---

- **A regression's inbox item no longer lingers when its revert PR is closed after a manual resume.** Resuming while the revert was still on its way kept the item for the revert to settle later; closing the revert PR then left it open forever. Once no revert is on its way and no regression holds the loop, the item is resolved, saying the revert didn't merge and the merge stands.
