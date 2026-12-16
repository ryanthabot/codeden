---
section: security
---

- **No secret from an evidence summary or file caption reaches a pull request or issue comment.** `attach_evidence` now redacts the summary and the file captions with the same redactor as its test output, so a token, an `Authorization` header, a `KEY=value` pair or a private key quoted there is posted as `[redacted]`, while ordinary prose, paths and pull request numbers stay readable.
