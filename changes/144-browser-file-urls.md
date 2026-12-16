---
section: security
---

- **The browser only opens web pages.** `browser_navigate` (and the browser panel's address bar) now refuses `file:`, `data:` and `about:` URLs, not just `javascript:` and browser-internal ones. The browser runs as your user with no folder restriction, so a `file:` URL could read any file on the machine, CodeDen's install token included.
