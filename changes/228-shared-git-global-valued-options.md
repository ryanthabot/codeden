---
section: fixed
---

- **`git --config-env` can no longer hide the subcommand from the risk classifier.** The write-target and tool-script readers kept their own copies of git's valued global options, and those copies missed `--config-env` and `--super-prefix`. So `git --config-env a=b clone url /etc/target` reported no write target while git cloned into `/etc/target`, and a `-c` alias after `--config-env` was never judged. All three readers now share one list.
