---
section: fixed
---

- **A revert that lands no longer strands another regression.** When an automatic revert merged and CI on the default branch was green again, the factory resumed its loop but left every other regression's inbox item open, and never sent its reverted work back to its builder. Resuming now settles them all: work whose revert merged gets its revise round, and one whose revert didn't merge keeps its merge, with its inbox item saying so.
