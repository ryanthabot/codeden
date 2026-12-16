---
section: fixed
---

- **`share_to_chat` refuses an oversized image before decoding it.** `imageBase64` now has a maximum, the length 20 MB of image bytes can take as base64, so a huge payload is rejected as invalid input instead of being carried in the request and decoded into memory first. The handler also checks the encoded length before decoding, whichever way it is called.
