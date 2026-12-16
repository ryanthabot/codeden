---
section: fixed
---

- **Numeric secrets under secret-named dotted keys are redacted again.** The shared redactor read a bare number after a dotted key whose last word looked like a file extension as a stack-frame line number, so `token.generation: 123456` stayed in the clear in the Markdown export, the factory's lessons, evidence comments and the pixel scene. A key now only reads as a file when its extension is short, and a number after a secret-named key is hidden whatever its length.
