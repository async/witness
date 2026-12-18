# Changelog

## 0.11.0 - 2026-12-18

### Added

- Add a box watchdog: a box still running after `boxTimeoutMs` (default 240000, or the `WITNESS_BOX_TIMEOUT_MS` environment variable) fails with the last step it recorded and the host's open handles, instead of holding the run until CI cancels it.
- Bound each teardown step (HMR evidence, closing pages, previews, the dev server) by `teardownStepTimeoutMs` (default 30000); a stalled step is reported on stderr and as a `teardown step stalled` timeline event, and the rest of teardown still runs.
- Add `PageUnansweredError` and `WitnessBrowser.discardAll()`. The CDP adapter listens for renderer crashes and bounds page content reads and evaluations at 10 s; `expect.page` assertions report "the page stopped answering" instead of a plain mismatch, and a stalled box or teardown step drops the pooled browser so the next box gets a fresh one.
- Add `initiatorStack` to each `pages[].networkRequests` entry: up to 12 script frames that started the request, async parents included.

### Changed

- Shutting down a browser sends SIGKILL when it ignores SIGTERM for 5 s, then stops waiting for it after another 5 s.
- A screenshot brings its tab to the front first and fails after 10 s without a frame.
- `click`, `hover` and `drag` scroll their target into view instantly and wait until its center is a finite point inside the viewport that the element itself (or a descendant) receives, so an overlay covering it no longer takes the click.

## 0.10.0 - 2026-12-18

### Added

- Add `expect.interaction(interaction, expectation)`: every page verb now returns the interaction it performed, and its recorded `reaction` (document replaced, navigations, requests, duplicate requests, layout shift outside the pressed element, time to next paint, time to settled, long tasks) is assertable with counts and budgets.
- Add `pages[].connections` and an `openConnections` count to `expect.page.outcome`, so leaked event streams and websockets are assertable; Vite's own HMR websocket is never counted.
- Add `afterReload: true` to every `expect.page` DOM wait, so "the state survives a refresh" is one line; `page.reload()` is now recorded as a `reload` interaction.
- Add `page.controls()`, which lists interactive controls from the accessibility tree with selectors the page verbs accept, so a box can visit every button on a page.

### Changed

- Mark each `pages[].navigations` entry as `document` (a new document loaded) or `same-document` (`pushState` or a hash change).
- Custom `WitnessBrowser` adapters must implement the new page capabilities (`addInitScript`, `onRequestActivity`, `controls`, a navigation kind, and a dispatch time from each input verb); the bundled CDP adapter does.

## 0.9.0 - 2026-08-22

### Added

- Add `type`, `hover`, `press`, `drag`, and `scroll` page interaction verbs, each recorded as driver-witnessed receipt evidence with typed text redacted by default and always for password fields.
- Add `interactions` counts to `expect.page.outcome` so recorded interaction evidence is directly assertable.

## 0.8.0 - 2026-07-03

### Added

- Add browser HMR state-preservation witness boxes for client and SSR fixtures.
- Add selector count and interaction coverage for browser witness assertions.
- Add box-authoring spec coverage for browser and HMR workflows.

### Fixed

- Match HMR edit evidence across equivalent absolute and project-relative path forms.
- Keep browser HMR state boxes focused on the edit that proves state preservation.

### Changed

- Migrate release and CI publishing to the generated Async Pipeline workflow.
