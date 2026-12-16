---
section: security
---

- **A stuck or blocked factory reason is redacted everywhere it is shown.** The item's own reason was already redacted, but the inbox item, a dark factory's recorded decision, the PM's notice, the revert pull request's comment and the loop's pause reason quoted it raw, so a token or key from an agent's error output, an audit line or a check detail could reach the PM and GitHub. They now all carry the redacted form, while the PR number, branch and check name stay readable.
