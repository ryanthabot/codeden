---
section: fixed
---

- **A push asks unless it only updates the session's own branch.** A plain `git push origin main`, `git push origin HEAD:main` or `git push origin <branch>:main` ran with no approval at Auto, so an agent in a dark factory could land its work on the default branch directly, past the pull request, the second reading and CI. Now any push that updates a ref other than the session's own branch asks, like a force push or a remote deletion; pushing the session's own branch stays free.
