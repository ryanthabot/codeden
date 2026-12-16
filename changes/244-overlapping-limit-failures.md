---
section: fixed
---

- **Overlapping limit failures no longer cross their messages.** When two turns of one session hit a usage limit before the first switch finished, the first switch acted on the second turn's limit and sent that turn's message again, while the second switch found nothing and released its turn to the automatic retry. Each failure now keeps its own limit and its own message: every turn is switched or released for itself, and no message is sent for another turn.
