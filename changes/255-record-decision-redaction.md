---
section: security
---

- **A recorded factory decision is redacted before it reaches the inbox and the digest.** The question, decision and reasoning that `factory_record_decision` records are agent-written and can quote code, logs or a config with a token in it; they now go through the same redactor as the other factory text, so a secret appears as `[redacted]` in the stored inbox item and the daily digest, while ordinary text stays readable.
