---
section: fixed
---

- **Abbreviated and clustered `git push` flags are read like git reads them.** Git accepts any unambiguous prefix of a long option and clusters short ones, so `git push --mir`, `--al`, `--tag`, `--delet` and `-ud` (set-upstream plus delete) slipped past the push rules as a plain push of the session's own branch. They now count as mirror/all/tags/delete pushes, while exact forms such as `--force-with-lease` keep their own meaning.
