---
section: fixed
---

- **Stack-frame line and column numbers stay readable when redacting.** The shared redactor treated `at token.ts:123:45` as a secret-named key with a value, so the location became `token.ts:[redacted]` in the Markdown export, the factory's lessons and the pixel scene's bubbles. A `line:column` location is now left alone, while real secrets such as `token: abc123` are still hidden.
