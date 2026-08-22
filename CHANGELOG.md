# Changelog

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
