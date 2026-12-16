---
section: security
---

- **A password-only connection string is redacted too.** The shared redactor's URL rule needed a user name before the colon, so a DSN such as `redis://:hunter2@cache.local:6379` passed through untouched into the Markdown export, the factory's lessons and audit details, and the pixel scene's bubbles. Credentials in a `scheme://` URL are now hidden with or without a user name, while URLs that carry none stay readable.
