---
section: security
---

- **No secret from a pull request's title, body or commit message reaches GitHub or the repository's history.** `create_pull_request` now redacts all three with the same redactor as the session export before it posts the pull request or commits, so a token, an `Authorization` header, a `KEY=value` pair or a private key quoted from code, logs or config is sent as `[redacted]`, while ordinary text and the `Fixes #N` link stay as they are.
