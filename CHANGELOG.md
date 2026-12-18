# Changelog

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
