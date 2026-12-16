---
section: fixed
---

- **Numeric secrets under dotted keys are redacted again.** The shared redactor read a bare number after any dotted key as a stack-frame line number, so `db.password: 123456` stayed in the clear in the Markdown export, the factory's lessons, evidence comments and the pixel scene. Only a key that looks like a file name (`token.ts:123`) now keeps its number, `line:column` locations are still left alone, and a short numeric secret such as `spring.datasource.password: 1234` is hidden too.
