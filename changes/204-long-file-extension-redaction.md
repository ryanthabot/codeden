---
section: fixed
---

- **Stack frames from files with long extensions keep their line numbers when redacting.** The shared redactor capped a file extension at five letters, so `at auth.svelte:1234` became `at auth.svelte:[redacted]` in the Markdown export, the factory's lessons and the pixel scene's bubbles. An extension can now be any length, while config keys whose last word names a secret (`db.password: 123456`, `api.token: 123456`) stay hidden.
