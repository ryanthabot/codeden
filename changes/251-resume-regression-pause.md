---
section: fixed
---

- **A regression pause lifts itself once the default branch is green again, whatever path set it.** A pause from a revert whose own CI on the branch was still red, or from a revert that couldn't merge, now ends by itself when CI turns green (a person fixed the branch forward or re-ran the workflow), instead of waiting for someone to resume the loop. A pause for another reason, like a failure streak or the daily budget, still stays.
