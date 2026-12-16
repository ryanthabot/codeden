---
section: fixed
---

- **A provider switch that hangs no longer blocks the automatic retry.** When the readiness check or another step of a usage-limit switch stops answering, the switch lets the automatic retry continue the failed turn after two minutes, and later switches are no longer queued behind it.
