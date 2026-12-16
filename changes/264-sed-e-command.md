---
section: security
---

- **The commands sed's `e` command and `e` substitution flag run are judged by the risk classifier.** GNU sed runs the rest of the line as a shell command (`sed '1e rm -rf ~/x' f`), and for a substitution with the `e` flag it runs the whole pattern space (`sed 's/x/rm -rf \/x/e' f`), but only sed's file reads and `-i` writes were judged, so at Auto the command ran without asking. The scripts given with `-e`/`--expression` (or the first operand) are now read for both forms, and a pattern space that isn't written out asks as a command that is only known when it runs.
