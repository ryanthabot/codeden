CodeDen is the ultimate tool for Agentic Coding.
- It has support for all major providers and agentic coding features.
- It offers full traceability - like what subagents are doing, costs and much more.
- The UI is sleek and easy to navigate for "vibe coders" and experienced developers alike.
- It "scales with the user" - users can create single sessions themselves, use PMs, Orchestrators, scale up to software factories and atonomous "dark factories"
- Automations are easy to create and share, allowing users to easily switch on tasks that automatically run in the background
- CodeDen supports agent skills, memory files, MCP servers and modern agentic coding tech
- CodeDen does not waste space. Worktrees are automatically cleaned and removed once sessions are archived.
- CodeDen supports advanced ADE features, like integrated browsers, computer use, dedicated agent computers and much more.
- Your job is to stay informed and up to date with the tools and features available in modern ADEs.
- Your job is to research the latest developments in software factories, dark factories and agentic coding tools to ensure CodeDen is on the cutting edge.

# Vision

This is our fork of CodeDen, the local-first app for running coding agents side by
side and for letting a factory take GitHub issues through to merged pull requests.
It is a self-updating CodeDen. The dark factory improves the app, releases it, and the
app we run installs those releases by itself. Nobody approves anything along the way.

The fork exists for one kind of owner: someone running several projects at once, day
and night, on one ordinary Windows PC, mostly on free-tier models, who is not at the
PC all day. The owner sets direction in this file, turns the factory on, and can
always stop it with the kill switch. Everything else is the factory's job. Upstream's
design (`docs/DESIGN.md`) stays the source of truth: we add to it and fix what hurts
this owner, and we stay close enough to the official project that its fixes keep
merging in and ours can be offered back.

## Goals

### Nobody waits for the owner
- The factory never stops for an approval, a question or a release. When it cannot
  proceed on one item, it takes the next and records why.
- A decision the factory makes on its own is recorded with its reason and is easy to
  reverse. The owner reads these in the daily summary.
- Only this file says what needs a human. Nothing is held because of a file's name,
  and anything the app still holds on its own is a bug in this fork to fix.
- Agents in this project run without command approvals. Read-only commands are
  recognised, and the rest follow the project's permission level (#11).

### A self-updating app
- When `main` is green, the fork releases by itself: version bump, changelog from the
  fragments, desktop installers on a GitHub Release.
- The app we run updates itself from those releases. The owner never installs by hand.
- A release that fails to build or test is not published, and the app keeps the
  version it has. The previous release stays available to go back to.
- The fork never publishes to the official package on npm.
- Pressing Update never removes anything of ours. Every release is the official
  project's latest changes merged with ours, and the app checks only this fork's
  releases, never another feed.
- Each release of ours carries its own number, so the updater always sees it as newer
  than the version installed.

### A vision that keeps growing
- This file is a living document. Each round the factory may add a goal, sharpen a
  principle, or move a shipped behaviour into "Where it stands today", and names the
  evidence for each change.
- The factory may add to this file and correct it to match what shipped. It never
  removes or weakens a goal, a principle or a safety line; those changes are the
  owner's.

### A dark factory that never runs out of work
- While the factory is on, it always has work: the owner's priorities first, then open
  issues, then its own findings. When the queue is empty, the scout looks for the next
  most valuable change against this vision instead of stopping.
- A priority the owner sets outranks anything the factory finds on its own, until the
  owner changes it.
- Follow-ups to a merged change stop after two rounds. What remains is held and
  reported in one place.
- When the owner says to finish up and stop, the project manager carries that out
  without a second click.

### Take every upstream update and lose nothing
- When the official project's `main` moves, a sync pull request brings it into ours
  by merge, never by rebase or force-push, so every change of ours stays in the
  history.
- A sync pull request merges on its own when CI is green. On a conflict, the factory
  takes the official change and puts ours back on top of it. It never settles a
  conflict by dropping something of ours. If it cannot do that with tests green, our
  `main` stays as it is and the sync is reported as held.
- After every sync, CI proves that our own behaviour still works. Each fork-only
  change has a test or a visible marker, so a change that silently disappeared fails
  the build.
- Our changes stay easy to put back: one logical change per commit, small, and
  additive where possible (new files, modules and settings before edits inside official
  code). Where our code hooks into official code, the hook is a few lines.
- The changelog is written only as fragments under `changes/`, so a sync never
  conflicts on `CHANGELOG.md`. When both sides add a database migration, ours is
  regenerated to sit on top of the official chain.
- Every fork-only change is labelled `send upstream` or `keep in fork` (#9, #13). When
  the official project accepts one of ours, we drop our copy in favour of theirs at
  the next sync, so the distance between the two stays small.
- Offering a change upstream is the owner's to trigger. The factory never writes to
  another repository.
- Our versions say which official version they are built on.
- Only the official `main` syncs by itself. Other forks are brought in when the owner
  asks.
- Our goals are added below the official project's vision in `.codeden/VISION.md`, and
  its text is never changed. On a sync, the official edits land in its part and ours
  stay below.

### Run many projects on one PC, unattended
- A session starts promptly even while a storage scan, a backup or many agents are
  running (#2, #6).
- Work is limited across all projects by free memory, not per project (#4), with a
  performance mode for a 6-core, 32 GB laptop (#7).
- Nothing breaks under load: no "Failed to execute statement" (#10), no orphaned
  servers (#5), no lost queue.
- "Finish and pause" lets running work end, saves the queue, and continues after a
  restart (#12).
- When the factory stops itself it says why in one sentence and offers the one action
  that restarts it. A false alarm never holds work for hours: when the cause clears on
  its own, the factory resumes by itself.

### Survive free-tier models
- When a model hits its limit or its endpoint is unavailable, work fails over to the
  next model on the project's list, and the owner sees which one failed and which took
  over (#3, #23).
- Model scores (accepted, sent back, failed) let the owner drop weak models (#20).
- A project's manager follows the same fallback rules as any other session. A default
  agent that cannot launch never leaves a project without a manager, and the owner is
  told what to fix.

### Give the owner one control page
- One place to answer and clear factory questions (#8), in plain words. Decisions the
  factory made on its own are folded into a digest and never left as open items.
- Send once: one long instruction, split per project, checked, then tracked to done
  (#24).
- A daily summary across projects (#18), deadlines that warn early (#17), proof with
  merged and live kept apart (#16), project groups (#19), an income goal from a source
  the owner connects (#22), all usable on a phone (#21).

### Wake people only when something changed
- The orchestrator and the project managers are woken when something changed. An
  unchanged state is not announced again, and repeated notices about one thing arrive
  as one.

### Where it stands today
- `main` is the official 0.13.2 plus the fork's own commits: faster session start, one
  reused OpenCode server, model fail-over on limits, a slow start that no longer fails
  a session, cached storage sizes, and contracts and stubs for Send once.
- The factory and the dark factory are marked experimental upstream. The control page
  is a stub.
- None of the following exists yet: releases cut by the fork, an app that updates from
  them, a sync with the official project that runs by itself, a vision the factory
  updates, a factory that resumes itself after a false alarm, a manager that falls back
  when its agent cannot launch, owner priorities that outrank the factory's findings, a
  digest that replaces informational inbox items, and wake-ups that wait for a change.
- The open issues are the honest list of what is still wrong. An issue closes when the
  behaviour works, not when a pull request merges.

## Target users

- The owner: runs several projects, mostly at night, on a 6-core Windows laptop with
  32 GB, on free-tier models, and checks in from a phone.
- Their agents: project managers, builders, reviewers and scouts that keep working, or
  stop cleanly with a visible reason, when a model, a disk or a process fails.
- Other users of the official project, who should be able to take any fix we offer
  without adopting the fork.

## Principles

- Upstream's rules are ours: contracts first, small modules, capabilities read from
  the provider and never from its name, append-only events, `docs/DESIGN.md` as the
  locked design.
- Tests stay the minimum that guards core behaviour: security, data, the session flow,
  the factory's merge gates, install and update. No tests for presentation, and nothing
  added to the slow or end-to-end suites unless asked.
- Honest state everywhere: "not checked" is shown and never left blank, merged and live
  are different words, and a feature is described as it ships.
- Unattended-safe: a failure loses no queued work and never stops silently.
- Safety without approvals: a second reading before each merge, tests and CI green, a
  release only from green `main`, a previous release to return to, and the kill switch.
- Reversible first: when a choice is unclear, the factory takes the one that is easiest
  to undo.
- Quiet by default: the owner's attention is spent on what needs a decision, and
  nothing else asks for it.
- The app is described on its own terms. Other tools are never named as inspiration in
  code, docs or commits.

## Out of scope

Things the factory never does, so they never come up for approval:

- Spending money, paid services, new accounts or credentials.
- Publishing to the official package on npm, or writing to the official repository or
  anyone else's fork. Reading them is fine.
- Rebasing or force-pushing our `main`.
- Widening what agents may do, or weakening the risk classifier. Changes there only
  tighten or fix.
- Removing or weakening a goal, a principle or a safety line in this file.
- Provider-specific branches in the UI or orchestration.

## Quality bar

Merge rule: the factory merges on its own review when all of this holds. When
something is unclear, the factory takes the choice that is easiest to undo and records
it, instead of waiting.

- `pnpm typecheck`, `pnpm lint` and `pnpm test` pass, and the PR's CI checks are green.
- New messages, events, entities and settings are added to `packages/contracts` first,
  with a round-trip test.
- A user-facing change adds its changelog fragment under `changes/`. `CHANGELOG.md` is
  not edited by hand.
- No token, secret or credential appears in a log, transcript or commit.
- A shipped migration is never edited or deleted. New ones sit on top of the chain.
- A change that fixes an open issue names it, and the pull request states what was not
  checked.
- A finished session leaves nothing behind: its work is committed and pushed, or the
  session says what it left and where.
- A change to a locked decision in `docs/DESIGN.md` states its reason and updates the
  decision table in the same change.
- A change to this file adds or corrects. It never deletes a goal, a principle or a
  safety line.
- A message to the owner leads with what happened and what, if anything, they need to
  do.

## Protected areas

Nothing here needs the owner's approval while the dark factory is on. The lines the
factory never crosses are listed under Out of scope. The owner's controls are this
file and the kill switch.
