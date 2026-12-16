---
section: fixed
---

- **The program `git push --exec` or `--receive-pack` names is now checked by the risk classifier.** Both options run the given program as push's receive-pack side (on this machine for a local-path remote), but their value was skipped as a plain option value, so `git push --exec='rm -rf ~/x' origin HEAD` of the session's own branch came out safe. The program is now judged like a command line, in the `--opt value` and `--opt=value` forms and git's unambiguous abbreviations.
