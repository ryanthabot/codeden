---
section: security
---

- **Legacy PGP secret-key armor is redacted.** The shared redactor hid `PGP PRIVATE KEY BLOCK` armor but left the older `-----BEGIN PGP SECRET KEY BLOCK-----` … `-----END PGP SECRET KEY BLOCK-----` spelling intact, so a private key from old tools or exported keyrings could reach the Markdown export, attached evidence or the factory's lessons. Both spellings are now hidden whole.
