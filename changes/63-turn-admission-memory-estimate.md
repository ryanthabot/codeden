---
section: fixed
---

- **Turns wait for the memory they need.** Admission now keeps the memory reserve free and still requires room for a turn's own memory estimate, so a turn no longer starts just because free memory is above the reserve and pushes the machine into swapping. The wait reason says how much a turn is estimated to need.
