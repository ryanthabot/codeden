---
section: changed
---

- **Unknown groups answer an empty plan list again.** Asking an unknown or deleted project group for its plans answers 200 with an empty list instead of 404, undoing the check that said the group wasn't there. A client can't tell it from a real group with no plans.
