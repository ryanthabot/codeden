---
section: fixed
---

- **Terminals no longer leak Windows console resources.** A terminal's ConPTY host process, conout worker and handles are released when its shell exits, when it is closed, and when its session stops, and a live terminal's pseudoconsole is closed before its shell so the host exits with it. After hours of factory load Windows could run out of console quota (`ERROR_NOT_ENOUGH_QUOTA`, `0x800700E8`) and new terminals failed to start; that failure now says what happened and that restarting CodeDen releases the terminals.
