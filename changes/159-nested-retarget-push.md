---
section: fixed
---

- **A retarget inside a subshell or `bash -c` can no longer hide a bare push.** `(git branch -u origin/main) && git push` writes the branch's upstream just like a retarget in the line itself, but the push after it was still judged by the old upstream, so it could follow the new one and land the session's work on the default branch. A bare push now asks whenever anything earlier in the line may have retargeted the upstream, including a command it ran in a subshell, a block, a command substitution or a shell script.
