---
section: security
---

- **Read-only sessions refuse a `gh api` field glued to its shorthand.** `gh api graphql -fquery='mutation { ... }'` (or `-Ftitle=x`) sends a request body, but the read-only check only knew the separated `-f value` and `-f=value` forms, so it let the glued write through. Any `-f`/`-F` shorthand with its value attached is now treated as the write it is.
