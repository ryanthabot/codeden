---
section: security
---

- **A private key in an audit's output no longer leaks through its tail.** The full audit output is redacted before the last three lines are taken and the 300-character cut is applied, so a key whose `BEGIN` line sits above the tail leaves no base64 body in the security check's detail or the pull request comment.
