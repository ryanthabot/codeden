---
section: fixed
---

- **A held issue's failed item stays parked.** A failed item that the loop would put back by itself (an infrastructure failure) is no longer recovered and started while its issue carries `factory:hold`, and it no longer holds a drain; the hold answer and the Held list say so. Reverts, which are never held, still recover.
