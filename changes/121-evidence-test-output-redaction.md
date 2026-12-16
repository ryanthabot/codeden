---
section: security
---

- **No secret from attached test output reaches a pull request or issue comment.** `attach_evidence` now redacts its test output with the same redactor as the session export and the factory's check details, so a token, an `Authorization` header, a `KEY=value` pair or a private key printed by a failing test is posted as `[redacted]`, while test names, paths and stack lines stay readable.
