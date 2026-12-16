---
section: security
---

- **A reproduction report and a feature spec are redacted before they are stored or posted.** Everything `factory_report_reproduction` and `factory_submit_analysis` write (the summary, steps, failing output, spec, acceptance criteria and the stop reason) goes through the same redactor as the merge-check details, so a token, password or `Authorization` header from a failing command appears as `[redacted]` in the item and the issue comment.
