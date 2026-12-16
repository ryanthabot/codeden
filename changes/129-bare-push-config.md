---
section: fixed
---

- **A bare `git push` asks when git's push config could send it past the session's branch.** The upstream is not the only thing a bare push follows: `push.default=matching` pushes every branch present on both ends (main included), `remote.<remote>.push` gives the refspecs and `remote.<remote>.mirror` pushes everything, from `-c`, the repository's config or the user's global config. A bare push is now free only when those settings keep it on the session's own branch.
