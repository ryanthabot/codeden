---
section: security
---

- **Review verdicts stored before the redaction fix are redacted too.** On the next start, every factory item whose stored review still holds raw text gets the same redaction as a new verdict, recorded as a normal item update. A token or key an old reviewer quoted no longer reaches the factory panel, the revise and integration prompts, or the follow-up issues filed from it.
