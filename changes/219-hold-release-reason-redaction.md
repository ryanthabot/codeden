---
section: security
---

- **A hold or release reason is redacted before it is stored and posted.** The reason you or the PM give for holding an issue out of the factory loop, or letting it back in, now goes through the same redactor as every other agent or person text before it reaches the factory's hold record, the item's note and the issue comment, so a token or password quoted in it appears as `[redacted]` instead of landing in SQLite and on GitHub. The rest of the reason stays readable.
