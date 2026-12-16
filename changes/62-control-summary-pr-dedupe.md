---
section: fixed
---

- **The control page no longer hides a project's merged pull request behind another project's.** Pull request numbers are per repository, so the dedupe that keeps a factory merge from being listed twice now matches on the project and the number: a factory merge of #12 in one project no longer hides a session's pull request #12 in another that merged the same day.
