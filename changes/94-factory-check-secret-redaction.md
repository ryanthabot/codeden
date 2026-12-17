---
section: security
---

- **No secret from a check reaches a public pull request comment.** An audit's output and a reviewer's findings are redacted where they are stored (the item's check details and failure reason) and again before the factory posts them, so a token, an `Authorization` header or a private key can no longer appear on the PR, in the PM's status or in the digest.
