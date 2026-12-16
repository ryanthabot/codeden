---
section: fixed
---

- **A reset retry no longer forgets where a role belongs.** When every model was limited, the retry at the earliest reset now acts on the limits it waited for and keeps them, so a role moved again by that retry still knows its home provider's reset time and goes back when it passes, and a model that just hit its limit can't be picked again. A retry that lands back on home's own model clears the reset time it no longer needs.
