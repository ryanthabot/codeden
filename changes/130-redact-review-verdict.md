---
section: security
---

- **A review verdict is redacted before it is stored.** Every text field of `factory_submit_review` (the summary, criterion text and notes, vision and tests notes, security concerns, follow-up titles and areas) goes through the same redactor as the merge-check details, so a token or key the reviewer quotes appears as `[redacted]` in the factory panel, the event log, the builder's revise prompts, the integrator prompt and any follow-up issue filed from it.
