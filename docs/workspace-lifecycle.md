# Workspace lifecycle and runner operations

## Upgrading

CodeDen applies retention policy 2 to existing homes, including homes that previously disabled inactivity cleanup. Back up the CodeDen home and the repositories before upgrading. Open **Settings → Storage & runners** to change limits or pin a task. Clean tasks with an open PR may be released. The PR and remote branch stay intact.

| Event | Default action |
| --- | --- |
| First minute after launch and every five minutes | Reconcile release intents and check eligible directories and idle compute |
| 15 idle minutes | Pause unused sandbox compute and keep its disk |
| 30 minutes after merge or 24 hours of inactivity | Release an eligible local checkout |
| Archive or Finish and release | Attempt immediate release. Finish keeps the conversation visible |
| Disk below 10 GiB free, or workspaces near 20 GiB logical | Sweep, releasing the least valuable work first, then recheck admission |
| 30 days after a release | Optional retirement of a verified, generated, merged local branch |

Logical sizes include hard-linked files. Deleting them may free fewer bytes. The dashboard shows disk free space, database, artifacts, trash, local task branches, checkpoint counts and a preview. Scans can lag file changes by five minutes. Pinned tasks, offline runners, open terminals or browsers, supervised processes, outstanding work, unrecognised folders, changed branches, hidden Git state and local changes require attention. An open terminal can block cleanup even if its conversation looks idle. Close it before retrying. Ignored build and dependency directories are disposable. Keep personal files outside them.

Under storage pressure (at 80% of the budget, or when a start is blocked) the sweep releases work down to half the budget, least valuable first: merged work, then branches with a pull request, then ended sessions with unmerged work, then idle ones, oldest first. A session start that finds the budget full sweeps and waits for that sweep before it decides. Running or waiting sessions, pinned tasks and worktrees with uncommitted changes are never released.

## Recovery

The session event log records the owning task, dependent conversations, checkout and release intent. Stopped conversations no longer hold a directory indefinitely. The server serializes transitions, checks users before removal and updates affected sessions together. The runner checks the repository, registration, branch, exact HEAD, index, files and local users before removing an owned checkout. Worktrees move to the existing Windows-safe trash where supported. CodeDen revisits pending releases after restart. A new Factory review uses a separate checkout at the candidate revision.

**Save and release** is deliberate. Inspect changes first. Git objects under `refs/codeden/recovery/` keep HEAD and the approved working tree and index, including untracked files. Do not save secrets. Git file content is subject to repository filters. Ignored files, timestamps, permissions outside Git's model and empty directories are outside this record. Back up the common Git directory with the CodeDen database. Deleting the repository loses its recovery objects. A normal archive never approves a dirty save. Forced discard is irreversible.

Restore from Storage & runners or send a message. A missing local branch can be recreated from the saved SHA. A moved branch or missing recovery object blocks restore. For a merged PR, use **Continue from latest** to open a new task with the previous PR and session as context. Review older sessions without starting compute. Pre-upgrade removals have no saved SHA and require the original branch.

### Moving a task to a fresh Upstash Box

Choose **Back up and delete Box** under **Settings → Storage & runners** for an idle, unpinned agent with a managed GitHub clone. Resume a paused Box first. Close terminals, checks and browser sessions. Inspect untracked files for secrets and move ignored files you need elsewhere. The action stops the provider session. Treat the entire Box outside the checkout as disposable. Stop external writers before starting. CodeDen serializes its own operations. A terminal opened directly through the upstream console can still change files.

CodeDen builds a complete Git bundle including unpushed commits, branches, tags, checkpoint refs and separate trees for the index and working files. It tests a fresh checkout in the Box and compares the files. It writes the bundle under `box-backups/` in the server home and records its SHA-256 and the recovery point in the session log. It reads the backup back and rechecks the source before deletion. A failed check leaves the source in place. After an interrupted deletion the server reconciles the recorded intent without retrying the delete. An ordinary pause or archive never approves the transfer.

The current limit is 64 MiB per compressed bundle. Ignored files, stashes, nested repositories, unsupported refs, shallow clones and unfinished Git operations can block a backup. The bundle covers Git file content. Empty directories, timestamps, other filesystem metadata, Git configuration, provider sessions and credentials, and files outside the checkout are excluded. Bundles can contain sensitive code and history. Protect and back up the server home including its database and bundles together. The latest bundle is kept after restore until superseded by a new save.

Restore from the same panel or send the session a message. The project must still target Upstash Box. CodeDen checks the backup before provisioning, then imports it into a fresh Box without fetching the original repository. The conversation remains in CodeDen. The provider starts a new session, so include the relevant task context and reinstall dependencies as needed. Cloud charges can apply.

### Factory work

The factory picks providers for the target project using the credentials delegated to its runner. A local login does not grant access to a remote provider. A provider that fails on a real turn still backs off. Sessions queued for runner capacity retain their brief and place in the loop.

A configured audit stays required when the builder works on a remote clone. The builder’s runner checks for a clean checkout at the pull request revision before and after the command. A missing or disconnected runner cannot produce a pass. Remote audit commands use the same whitespace-separated program and arguments as local audits. Put complex pipelines in a script in the repository. The runner can wake to run the audit.

When the factory finishes with a Box, it tries to pause it immediately. To reclaim Box slots automatically, enable cleanup and **Back up and delete clean factory Boxes** in Storage & runners. That setting gives permission to delete a finished Box after a verified clean backup. Files outside the clone, provider logins and runtime state on that disk are discarded. Pinned, busy or unverifiable work stays protected. Dirty work needs manual review. Already paused Boxes stay asleep. Recovery of a saved task requires capacity for a new Box.

### Connecting Codex on a private Box

1. On the server computer, enable **Allow device sign-in on a private Box** under **Settings → Storage & runners**. Select a GitHub project that uses Upstash Box.
2. Start a Codex task. Choose **Use my subscription** to require that login even if a server API key is configured. Without a server key the task asks you to sign in automatically. Upstash charges are separate.
3. Choose **Sign in on this Box** in the task, then **Open OpenAI**. Enter the one-time code on the OpenAI page and approve the request. Keep the code private. If the option is disabled, review [Codex authentication](https://developers.openai.com/codex/auth/). Storage also shows a command you can run in the matching Box terminal.
4. The queued task starts on that Box. After 15 minutes without approval, CodeDen tries to pause the Box. Choose **Resume** in Storage to try again. To sign out, stop the task and use **Check account** and **Sign out** on its active Box.

The login stays under `/workspace/home/.codeden-codex` on that Box. Anyone who controls the disk or code that runs on it could use the account. Never share it with untrusted projects. CodeDen does not copy desktop login files. A pause retains the login, a replacement Box needs a fresh sign-in, and an expired login requires the account owner to approve again. Device sign-in is available for Codex. Unattended tasks need delegated provider credentials.

### Reusing a private Box

Under **Storage & runners → Private Boxes**, enable **Personal** or **Trusted builds** per project. Reuse is off by default. A Box belongs to one project, repository, provider, purpose and credential type. Each group defaults to two slots. Global running, retention and monthly limits still apply. Lowering a limit or disabling reuse leaves existing disks alone.

- Personal tasks linked to an issue or pull request start on a dedicated Box. For other personal work, choose **Return to pool** on a clean task, or archive it with cleanup enabled. The server saves a Git bundle, rehearses a restore, verifies the checkout again, clears only the managed clone and pauses the Box. An open tool, dirty checkout or failed backup can block return. Inspect the task before removing files. Other files, tools, the runner journal and account state can persist on this disk.
- For the factory, trusted issue builds use their own pool and server credentials. When several providers are available, automatic selection prefers a compatible ready Box. Scouts, area reviewers, independent reviews, integrations, reverts and untrusted work get dedicated Boxes. If capacity runs out, check the board and Storage before increasing the limits.
- **Ready** means a slot is available for another compatible task. CodeDen verifies the runner and empty workspace again when waking it. **Held** means the handoff could not be verified. Inspect the Box in Upstash. **Outdated** means the idle Box has an older runtime. **Delete Box** permanently discards an unassigned disk, including its sign-in. Server backups stay available.
- Use **Refresh inventory** to check ownership, account status and costs. A sign-in check records the latest known status. It cannot guarantee that a subscription has quota for the next turn. **Recent releases** lists the latest workspaces still released.

## Operating a server

Run `codeden serve` as the same OS user that owns your projects. This foreground command opens no browser and omits the sign-in URL from service logs. Use `codeden status` for a health check. It exits with a nonzero code when the selected home has no healthy server. Run `codeden` from an interactive terminal on the host to open the running installation. Desktop can also attach to a server using the same home. For additional devices follow [remote access](remote-access.md). Keep a single server in charge of each home.

For example, a per-user Linux service can run the following unit. Set the executable and PATH to the installed locations of CodeDen, Node, Git and your provider tools. Enable the unit through your user service manager. Keep the server account running across logout if jobs must continue unattended.

```ini
[Unit]
Description=CodeDen server
After=network-online.target

[Service]
ExecStart=/usr/local/bin/codeden serve --home %h/.codeden
Environment=PATH=/usr/local/bin:/usr/bin:/bin
EnvironmentFile=-%h/.config/codeden/server.env
Restart=on-failure
RestartSec=10
UMask=0077

[Install]
WantedBy=default.target
```

Keep the optional environment file readable only by the server account. Stop the service before updating the package, then restart and check its status. A supervised installation leaves restarts to the service manager.

Use persistent storage for the server home, its projects and the local Git object stores. Run one active server per home. A SQLite writer lock on a separate file keeps a second process from taking over the scheduler. Use a local filesystem with reliable SQLite locking. Each Box uses a process lock for the private runner connection, pause and removal while running. These locks do not replicate state or elect a leader between independent server homes. The existing authenticated runner link conveys commands, events and MCP traffic. The server keeps a home runner for local services. Keep endpoints on loopback. Choose Docker or Upstash Box in a GitHub project's settings, or select a required backend for every role. Existing sessions stay assigned. Start a new task for a different backend. Docker needs an accessible engine and permission to build images. Its initial build installs the provider CLIs. Rebuild the image when changing the environment.

Provide secrets to the server process from your service manager. `CODEDEN_RUNNER_CREDENTIALS` is a JSON object mapping provider IDs to a dictionary of explicitly delegated environment variables ending in `API_KEY` or `AUTH_TOKEN`. Use dedicated, revocable credentials for trusted workloads. CodeDen limits the variables sent to those recognized by the selected provider adapter. For example, delegate `OPENAI_API_KEY` or `CODEX_API_KEY` for Codex, or `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` for Claude Code. The provider and its child processes may access those values. Never bake keys into an image, commit them or paste them into a chat. Local CLI sign-ins are not forwarded.

For Upstash Box, provide `CODEDEN_UPSTASH_BOX_API_KEY` on the server. The experimental backend labels Boxes with an installation identifier, uses a private live exec link and installs the server's published version at boot. Validate the runtime, egress policy, provider authentication, private-repository access, pause and wake on a test account before unattended use. Keep independent provider-side billing limits. The dashboard shows lifetime CPU and compute cost where reported for the Boxes currently labelled for this installation. A missing charge is shown as unavailable. Separately, CodeDen estimates monthly compute from local uptime and an operator-entered hourly rate. It excludes disk, snapshots, network and provider charges. CodeDen retains observed monthly increases in CPU and compute cost even after a Box is deleted. Counters spanning a UTC month are baselined at the first new reading. These observations can miss usage between readings. Missing charges are marked incomplete. The monthly limit blocks new starts and wakes when either observed compute or the estimate reaches the limit, and requires an hourly rate. Running tasks continue. Defaults allow four active and twelve retained runners per backend. Retained workspaces per backend works the same way for local checkouts: the five-minute sweep releases the oldest finished, clean ones beyond the limit, after the time policy, and never a pinned, in-use or changed one. A worktree kept for unsaved work is skipped, not retried every five minutes: archive the session again to retry, or discard its changes yourself. Lowering the limit below what exists starts releasing on the next sweep; raise it or pin a task first if you want to keep old checkouts.

A pause keeps storage and can incur ongoing charges. Unreachable or unverified resources are retained. Compare the inventory with the backend after a crash. A normal Docker archive checks the clone for uncommitted or unpushed work and stashes. A normal Box archive retains the disk until external recovery can be verified. Confirm an independent backup before any forced deletion. CodeDen does not prune unrelated worktrees, remote branches, shared caches, cloud snapshots, database history or checkpoint chains as a storage shortcut.
