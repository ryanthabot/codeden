---
section: fixed
---

- **Git global options, `-c` aliases and abbreviated flags are read like git reads them.** `git --namespace ns config --global core.pager "less"` was judged with `ns` as the subcommand, a glued `git -C<dir> push --force-with-lease` as running in the session's own worktree, `git -c 'alias.x=branch -D' x foo` (and `git -c alias.p=push p --force origin main`) as safe, and `git branch --del --forc b`, `git tag --del v1` and `git config --glob user.name x` as harmless. Each now asks like the command git really runs: the values of `--namespace` and `--exec-path` are skipped, a glued `-C`/`-c` counts like the separate form, plain (non-`!`) aliases are expanded into the git command they name, and long options match the unambiguous prefixes git accepts.
