---
section: fixed
---

- **A git alias that expands to another alias is followed to the command it really runs.** Git expands aliases recursively, so `git -c alias.a=b -c 'alias.b=branch -D' a` deletes a branch, but the risk classifier only judged the first level (`git b`, an unknown subcommand it allowed). The whole chain is now read, stopping at a loop (which git refuses to run), so a chained alias is judged as the command it runs.
