---
section: fixed
---

- **An older factory-handled failure stays in the digest's handled list on a busy project.** The resolved inbox list only returns its newest 1000 items, so an older failure the factory handled by itself could be left out of "Failures it handled on its own". The digest now reads the whole resolved inbox for that list, so nothing the factory handled is hidden by newer resolved items.