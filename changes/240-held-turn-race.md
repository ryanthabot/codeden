---
section: fixed
---

- **A held issue's turn-race failure stays parked.** A builder that lost a message race to its own turn is no longer put back to building or told to carry on while its issue carries `factory:hold`; it resumes when the issue is released.
