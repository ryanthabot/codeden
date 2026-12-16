---
section: changed
---

- **Fewer approvals for read-only PowerShell.** A long one-liner that only reads, lists, filters, groups or formats (`Get-ChildItem -Recurse | Where-Object { $_.Length -gt 1MB } | Select-Object FullName`, `Get-Content package.json | ConvertFrom-Json`, `git diff`, `log` and `status`) no longer asks for approval when it runs outside the worktree, and a script block that calls a method or runs a command from a variable still does. Agents are now told to prefer a small script in their workspace over a long shell one-liner, the same approval request is asked once even when a provider sends it twice, and each approval card says in plain words what will happen, what could go wrong and whether it can be undone.
