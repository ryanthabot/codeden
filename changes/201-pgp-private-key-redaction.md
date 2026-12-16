---
section: security
---

- **Armored PGP private keys are redacted like other private keys.** The shared redactor now hides the whole `-----BEGIN PGP PRIVATE KEY BLOCK-----` block, including its base64 body when the block is cut off, so a key pasted into a session no longer reaches the Markdown export, the pixel scene or the factory's lessons unchanged.
