---
section: security
---

- **Truncated armored PGP private keys are fully redacted.** A cut-off `-----BEGIN PGP PRIVATE KEY BLOCK-----` with `Version:`/`Comment:` armor headers no longer leaves its base64 body in the text, so a key pasted into a session doesn't reach the Markdown export, the pixel scene or the factory's lessons.
