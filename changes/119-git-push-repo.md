---
section: fixed
---

- **A `git push --repo` is checked like any other push.** With `--repo` the remote is already given, but the risk classifier still read the first refspec as the remote and dropped it, so `git push --repo origin main` looked like a plain push of the session's own branch and could land work on the default branch without asking.
