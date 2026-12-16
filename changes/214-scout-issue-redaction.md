---
section: security
---

- **A scout's filed issue is redacted before it is posted and stored.** The title, summary and acceptance criteria of `factory_file_issue` now go through the same redactor as the other factory text, so a token, key or password the scout quotes from a source file appears as `[redacted]` in the public GitHub issue and in the item's stored text instead of the secret itself.
