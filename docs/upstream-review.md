# Upstream review

The refresh target for issue #9, "Review the official open pull requests and issues" (copied from MylesThePro1/codeden#12). Upstream is [leonvanzyl/codeden](https://github.com/leonvanzyl/codeden), the official project this fork tracks. The issue holds the first look and the running triage; this file holds the latest re-check, so each release check starts from a current snapshot instead of from scratch.

Checked 2026-12-14 against upstream 0.13.2 (this fork's version). The check was read-only: nothing was posted upstream.

## Standing rules

- Check this again on each official release, and whenever this snapshot is older than the latest release.
- Never comment, review or open anything upstream without the owner's yes.
- Prefer helping an existing upstream pull request over making a competing implementation.

## Snapshot

| | |
|---|---|
| Upstream | leonvanzyl/codeden |
| Latest release | 0.13.2 (2026-12-13) |
| Open pull requests | 13 |
| Open issues | 21 |

### Open pull requests

Newest first.

| PR | State | Title |
|---:|---|---|
| 740 | open | feat(web): offer Photos and Files when attaching on a touch screen |
| 739 | open | fix(web): fit the Add project dialog and folder browser on a phone |
| 731 | open | feat(voice): on-demand read aloud and native local Kokoro TTS |
| 729 | open | feat: configurable attachment limits and streaming file uploads |
| 728 | open | feat(projects): let users create a new local project folder directly from the project picker |
| 727 | open | feat(projects): let users permanently delete a local project folder from the sidebar |
| 699 | open | refactor(server): move GitHub Issues behind a tracker-neutral IssueTracker seam |
| 696 | open | feat: add an Unrestricted permission level that never asks |
| 668 | open | fix(server): store runner events that arrive together in one transaction |
| 667 | open | feat(web): selectable and customizable themes |
| 645 | open | feat: per-project tech debt view with idempotent issue import |
| 604 | draft | fix(runner): keep CodeDen responsive under streaming load |
| 596 | draft | feat: project groups with shared skills and shared memory |

### Open issues

Newest first.

| Issue | Title |
|---:|---|
| 752 | When archiving a session, the associated worktree is not deleted. |
| 738 | Attach button on a phone doesn't offer the photo gallery |
| 737 | Add a project dialog doesn't fit on a phone |
| 732 | Orchestrator and PMs on Cursor refuse CodeDen's tools because they run in Cursor's ask mode |
| 720 | Design: an issue-tracker seam (so a project's issues can live outside GitHub) |
| 697 | BitBucket Support |
| 695 | feat: an "Unrestricted" permission level above Full that never asks, subagents included |
| 687 | Allow the addition of routers for providers/models, such as FreeLLMAPI. |
| 685 | Windows Orchestrator stays on Working after Codex returns its final answer |
| 682 | Feature: Gitea (and Forgejo) support for issues, PRs, checks and the factories |
| 661 | Make dark mode easier to read in bright rooms |
| 649 | Let the Software Factory split mixed features and choose builders by issue label |
| 647 | Feature request: Open remote CodeDen servers in the desktop app |
| 609 | New feature: Add GitLab support via GitLab CLI (glab) |
| 603 | Global cap on concurrently active sessions, with a queue |
| 599 | macOS desktop becomes unresponsive while an attached runner sustains one CPU core |
| 573 | Feature: Giga-Factory |
| 567 | Support Claude in Chrome (mcp__claude-in-chrome__*) in CodeDen sessions |
| 564 | Proposal: UI translation (i18n) with Brazilian Portuguese (pt-BR) as the first extra language |
| 562 | Support Pi.dev |
| 554 | Feature Request: Gemini image generation by login, not API |

## Triage

The rows from #9, with what this fork already does about each. Local numbers are ryanthabot/codeden issues and pull requests.

| Upstream | Topic | Suggestion | In this fork |
|---|---|---|---|
| PR 668, 604 | Speed under load | Most useful to us. See the separate issue | #6 + PR #28 (668's batching fix) and #7 (performance mode). 604 is still a draft upstream. |
| Issue 603 | Shared session limit | Build it | #4 + PR #31 |
| Issue 649 | Split features, choose a model by label | Build after model switching | #3 + PR #32 cover model switching; splitting mixed features has no local issue yet |
| Issue 685 | Orchestrator stays on "Working" on Windows | Check whether it happens with OpenCode | No local issue. Needs an owner-run check on Windows, not a code read. |
| PR 728 | Create a project folder from the picker | Nice to have. Test it | No local issue |
| PR 739, 740 | Phone screens | Useful for checking in from a phone. Test them | #21 (control page on a phone, which names 596, 739 and 740) |
| PR 696, issue 695 | Permission level that never asks | Don't use it. The maintainer found it would expose CodeDen's own tokens and logins | Declined for security; #11 is the safe alternative |
| PR 727 | Delete a project folder from the sidebar | Wait. It deletes real files | No local issue. Still a wait. |
| PR 731, 729, 667, 645, 596 | Voice, larger uploads, themes, debt view, project groups | Leave to the maintainer | Owner decision. Project groups: #19 + PR #33. |
| PR 699, issues 720, 697, 682, 609 | Other code hosts | Not needed | Declined |
| Issue 732 | Cursor only | Not needed | Declined |

## Not yet triaged

Open upstream items the table above does not cover: #752 (archiving a session leaves its worktree - it matches the vision's automatic worktree cleanup) and #599 (macOS desktop unresponsive under a busy runner) are worth a look; #687 (provider/model routers), #661 (dark mode readability), #647 (remote servers in the desktop app), #573 (Giga-Factory), #567 (Claude in Chrome), #564 (i18n, pt-BR), #562 (Pi.dev) and #554 (Gemini image generation by login) are lower priority here.

## Delta since the first look (2026-12-13)

- Pull requests: unchanged. The same 13 are open, and 604 and 596 are still drafts.
- Issues: 20 to 21. New: #752 "When archiving a session, the associated worktree is not deleted." Nothing in the table was closed.
- Releases: none since 0.13.2, so this is a re-check within the same release; the next release is the next scheduled check.
- Recommendations: unchanged. #752 is the only new signal, and it is a bug report rather than a feature to build here; the fork's own archive and worktree cleanup is separate work.

## Re-check

Read-only commands (GitHub CLI signed in as the owner):

```sh
gh release list --repo leonvanzyl/codeden --limit 1
gh pr list --repo leonvanzyl/codeden --state open --limit 100 --json number,title,isDraft,author,updatedAt
gh issue list --repo leonvanzyl/codeden --state open --limit 100 --json number,title,labels,updatedAt
```

Update the snapshot, triage and delta here, and #9's table if a recommendation changed. Post nothing upstream without the owner's yes.
