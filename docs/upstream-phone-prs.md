# Upstream phone/responsive PRs: what this fork has

Issue #21 asks for the control page to work on a phone, checking upstream PRs 596, 739 and 740
first and building only what is missing. The PRs were read on 2026-12-14 in
[leonvanzyl/codeden](https://github.com/leonvanzyl/codeden) (read-only: nothing was commented or
posted upstream).

| upstream PR | author | what it does | in this fork? |
|---|---|---|---|
| [#596](https://github.com/leonvanzyl/codeden/pull/596) | mvdpoel | Project groups with shared skills and memory | A different implementation ([#19](https://github.com/ryanthabot/codeden/issues/19), PR #33), not on `main` yet |
| [#739](https://github.com/leonvanzyl/codeden/pull/739) | ta1kun | Fits the Add project dialog and folder browser on a phone | Was missing; brought over here |
| [#740](https://github.com/leonvanzyl/codeden/pull/740) | ta1kun | Offers Photos and Files when attaching on a touch screen | Was missing; brought over here |

## #596, project groups

Not a phone fix: it is the project-groups feature, and its web work only incidentally helps a
narrow screen (`min-w-0`/`truncate` rows, `flex-wrap` toolbars, a `md:flex-row` page layout that
stacks below `md`, and a `sm:max-w-2xl` dialog). This fork builds project groups separately
(PR #33). Its page is already one column on a phone (a card grid that is `sm:grid-cols-2
lg:grid-cols-3`), and its group dialog caps its inner project list with `max-h-64 overflow-y-auto`
instead of the whole dialog. Nothing from #596 is needed for the phone work here, and its dialog
could use a `dvh` cap when the groups page lands.

## #739, Add project on a phone

Missing from `main`: neither `apps/web/src/lib/viewport.ts` nor the setup dialog had the change.
It is brought over as its own commit, adapted to this fork's files:

- the dialog is capped at `calc(100dvh - 2rem)`, laid out as a column, with the sources scrolling
  inside and the Add project row always in view;
- below `sm` the two source cards are compact one-line choices;
- the folder browser is one column below `sm`, with Home and the drives as a scrollable row above
  the list, crumbs that keep the open folder in view, and a touch hint ("Tap to select · › to
  open") on a coarse pointer;
- `useViewport()` gains `coarse` (the media query already existed).

## #740, attaching photos on a touch screen

Missing from `main`. Brought over as its own commit on top of #739's `coarse` field: on a coarse
pointer the composer's attach button opens a small Photos / Files menu, where Photos uses a second
image-only input (no `capture`) so Android and iOS open the photo picker; with a mouse the button
opens the file dialog directly, unchanged.

## Verification

The control page, the composer and the Add project dialog are checked at 390×844 in Chromium
(touch, coarse pointer) with the mock client; see the issue #21 pull request for the screenshots.
