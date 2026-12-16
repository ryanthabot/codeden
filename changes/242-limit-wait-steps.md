---
section: fixed
---

- **A usage limit resetting far in the future no longer retries in a tight loop.** A timer takes at most about 24.8 days, so a longer wait (a monthly limit, for example) fired at once and armed itself again, over and over, until the limit passed. The wait is now armed in steps and the message is retried only once the reset has actually passed.
