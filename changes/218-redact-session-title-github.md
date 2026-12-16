---
section: security
---

- **The session title no longer leaks a secret into GitHub.** The title is written from the first message, so a token pasted there could reach the evidence comment, the pull request body and the merge follow-up comment; all three now redact it like the rest of their text.
