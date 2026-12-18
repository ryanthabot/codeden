---
section: fixed
---

- **gh downloads are judged by where they write.** `gh release download` and `gh run download` now ask before writing outside the worktree, whether the target is the folder of `--dir`/`-D` (the current folder by default) or the file of `-O`/`--output`. Writing into the worktree or the OS temp folder still runs freely, and `-O -` writes to standard output.
