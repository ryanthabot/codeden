---
section: fixed
---

- **A git `-c` alias is judged as git's own words, not re-parsed as a shell line.** A `#` in the alias value (or in a later argument) started a comment, so `git -c "alias.x=rebase # -x 'rm -rf /other'" x` was judged as a plain `git rebase` and the command the exec option runs was never checked; an alias argument containing spaces was also split into several words. Git keeps `#` an ordinary argument and quotes grouping, so the rebase `-x`, difftool `-x` and filter-branch filters after them are judged now.
