---
section: fixed
---

- **Updates never come from the official npm package.** This fork never publishes to npm, so the built-in npm update check and `codeden update` install are off: they could only ever install the official build and drop fork changes. Updates now come only from this fork's GitHub Releases through the desktop app, which keeps checking, downloading and installing them (including in auto mode). Rolling back to, or restarting into, a version already installed on this machine still works.
