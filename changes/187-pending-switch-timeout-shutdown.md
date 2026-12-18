---
section: fixed
---

- **A pending provider switch no longer keeps CodeDen running after it stops.** Its two-minute timeout is cleared on shutdown (and no longer holds the process open on its own), so stopping or restarting the server doesn't wait for a hung switch.
