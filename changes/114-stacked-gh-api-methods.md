---
section: security
---

- **Read-only sessions now refuse stacked `gh api` method flags that end in a write.** When several `-X`/`--method` flags are given, the read-only check now uses the last one — the method `gh` actually sends — instead of the first, so forms such as `gh api -X GET -X DELETE …` are refused.
