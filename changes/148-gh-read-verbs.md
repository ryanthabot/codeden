---
section: fixed
---

- **Reading `gh` commands no longer ask for approval.** `gh auth status`, `gh run watch`, `gh run download` and `gh release download` only read GitHub and the login, so Auto no longer sends them to an approval card, and a read-only session may run `gh auth status` and `gh run watch`. Downloads still can't run in a read-only session because they write files, and `gh auth status --show-token`, which prints the login's token, still asks as before.
