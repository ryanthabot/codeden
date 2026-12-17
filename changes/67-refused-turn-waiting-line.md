---
section: fixed
---

- **A refused turn leaves the shared limit's waiting line when it is gone.** A turn refused for the shared concurrency limit is dropped from the line once its session no longer exists, is archived, or has no queued work left. It no longer caps another project at half the limit although nobody else runs, and is no longer retried on every freed slot.
