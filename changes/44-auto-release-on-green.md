---
section: added
---

- **Automatic patch releases on green `main`.** After a successful CI run on `main`, CodeDen now starts a patch release by itself when there are changelog fragments to ship, skipping release commits and already-tagged heads so the release is never duplicated or run with nothing to release.
