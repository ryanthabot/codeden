---
section: fixed
---

- **The command of an `ext::` URL and the program `GIT_SSH` names are judged like other commands git runs.** With `protocol.ext.allow=always`, git's ext transport runs what follows `ext::` as a local command, and `GIT_SSH` (when `GIT_SSH_COMMAND` is unset) names the program that connects, but the risk classifier read neither: `git -c protocol.ext.allow=always ls-remote 'ext::touch proof.txt'` and `GIT_SSH=./evil.sh git ls-remote ssh://host/x` were judged safe. Both are now read, so the command they run is judged, and one that writes outside the worktree asks.
