---
section: added
---

- **A control page across all your projects.** `/control`, in the sidebar after the Inbox, shows one screen of the day across every project: what went live today (factory merges, reverted ones marked, and session pull requests merged that day, kept apart), what is stuck and why in plain words, and what needs an answer from you. Each list is short and links to the project, work item, session, pull request or inbox entry, and an empty section says so ("Nothing is stuck") instead of staying blank. It rolls up the per-project factory digests without replacing them, and stores nothing: the summary is computed when the page reads it (`GET /api/control/summary`).
