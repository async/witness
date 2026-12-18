# Box Authoring

## Principle

The authoring API must be Vite Environment API-first.

Async Witness may use browsers, CDP automation, or framework adapters internally, but the
public model should not be a thin browser test wrapper. The public model should
read like:

```text
project files + Vite config -> Vite environments -> project edits -> environment evidence -> receipt
```

The source of truth is the user's resolved Vite config and its environments.

## File Shape

Preferred files:

```text
*.box.ts
*.box.tsx
```

Recommended export:

```ts
import { box } from '@async/witness';

export default box('message updates without reload', async ({ browser, project, expect }) => {
	const page = await browser.visit('/demo');

	const change = await project.edit('src/message.ts', {
		replace: ['before', 'after'],
	});

	await expect.edit(change, {
		client: { hmr: 'accepted' },
	});
	await expect.page.text(page, '#message', 'after');
});
```

Named exports are allowed when one file naturally contains related pipeline
states:

```ts
import { box } from '@async/witness';

export const Hmr = box('message hmr', async ({ browser, project, expect }) => {
	const page = await browser.visit('/demo');
	const change = await project.edit('src/message.ts', {
		replace: ['before', 'after'],
	});

	await expect.edit(change, { client: { hmr: 'accepted' } });
	await expect.page.text(page, '#message', 'after');
});

export const Preview = box('dashboard preview', async ({ pipeline, expect }) => {
	const build = await pipeline.build();
	const preview = await pipeline.preview(build);

	const page = await preview.browser.visit('/dashboard');
	await expect.page.text(page, 'h1', 'Dashboard');
});
```

Named exports should not become Storybook-style args. They should represent
related Vite pipeline states or QA workflows.

## `box(...)`

`box` is the project primitive. It defines a Vite pipeline recipe and the
receipt Async Witness should produce.

A visible UI state is also a `box`. Async Witness should not add a separate Storybook
story primitive. The UI can treat boxes that visit browser-capable environments
as state-gallery entries.

Recommended overloads:

```ts
box(run);
box(name, run);
box(options, run);
```

Option sketch:

```ts
type BoxOptions = {
	name?: string;
	tags?: string[];
	modes?: Array<'dev' | 'build' | 'preview' | (string & {})>;
	ui?: boolean;
};
```

Names are optional (decision 2026-06-10, following Storybook CSF3's derived
titles). Anonymous boxes derive a display name at discovery time:

- an explicit `name` always wins;
- a default export derives the file basename: `cart.box.ts` → `cart`;
- a named export appends the export name: `export const full` in
  `cart.box.ts` → `cart: full`;
- when two derived names collide, the colliding ones upgrade to
  relative-path bases (`scenarios/cart`) instead of erroring — two
  directories may legitimately contain a `cart.box.ts`.

Derivation is the floor for quick boxes and gallery states whose filename is
the name. Descriptive explicit names stay the recommended practice for
pipeline boxes: a name like `csr hmr: injected attribute appears without
reload` is a one-line spec the receipt prints back.

Examples:

```ts
box('hmr updates without reload', async (ctx) => {
	// Vite environments, project edits, assertions, and receipt checkpoints.
});

box('empty cart', async ({ browser, expect, receipt }) => {
	const page = await browser.visit('/cart?state=empty');

	await expect.page.text(page, '[data-cart-count]', '0');
	await receipt.capture('empty cart');
});

box(
	{
		name: 'preview build visits dashboard',
		tags: ['preview', 'build'],
		modes: ['preview'],
	},
	async (ctx) => {
		// Build/preview pipeline.
	},
);
```

Optional metadata should be small and receipt-oriented, not Storybook args:

```ts
box(
	{
		name: 'empty cart',
		tags: ['ui', 'cart'],
		ui: true,
	},
	async ({ browser, expect, receipt }) => {
		const page = await browser.visit('/cart?state=empty');

		await expect.page.text(page, '[data-cart-count]', '0');
		await receipt.capture('empty cart');
	},
);
```

`ui: true` means "show this box in the state gallery." It should not imply a
component renderer, controls panel, args object, or synthetic route.

## Context

The callback receives a narrow Vite-centered API:

```ts
type BoxContext = {
	environment: EnvironmentApi;
	browser: BrowserEnvironmentAlias;
	project: ProjectApi;
	pipeline: PipelineApi;
	expect: ExpectApi;
	receipt: ReceiptApi;
};
```

No top-level `visit`, `ssr`, `http`, `edit`, or generic `page` object should be
part of the core context.

## UI State Boxes

UI state boxes are the visual state-browsing surface.

They should use the same API as pipeline boxes:

```ts
import { box } from '@async/witness';

export default box('empty cart', async ({ browser, expect, receipt }) => {
	const page = await browser.visit('/cart?state=empty');

	await expect.page.text(page, '[data-cart-count]', '0');
	await receipt.capture('empty cart');
});
```

The state gallery should show this box as a visual state because it visited a
browser-capable environment and captured page evidence.

UI state setup may come from the app itself:

```ts
const page = await browser.visit('/checkout?payment=failed');
```

Or from project edits when the state exists in local app data:

```ts
const change = await project.edit('src/dev/cart-state.json', {
	replace: ['"items": 3', '"items": 0'],
});

const page = await browser.visit('/cart');

await expect.edit(change, { client: { hmr: 'accepted' } });
await expect.page.text(page, '[data-cart-count]', '0');
```

This keeps the UX close to Storybook's useful part, browsing named UI states,
without inheriting Storybook's separate story runtime.

UI state boxes should avoid:

- Storybook CSF exports
- args/controls as the primary state model
- component rendering as the happy path
- synthetic `/__witness/story/...` app routes as the state surface
- generic browser or network mocking as the core setup model

The primary state surface remains:

```text
real app route through a browser-capable Vite environment
```

## Environment API

`environment.<name>` is generated from the user's resolved Vite environments.

For a simple app:

```ts
environment.client;
environment.ssr;
```

For a framework or plugin app:

```ts
environment.rsc;
environment.edge;
environment.worker;
```

The environment names come from Vite, not from Async Witness. Async Witness should derive them
from `resolvedConfig.environments`, `server.environments`, and
`builder.environments`.

Each environment exposes only capabilities it can actually support:

```ts
await environment.client.visit('/demo');
await environment.ssr.request('/demo');
await environment.rsc.import('/src/entry.rsc.ts');
```

Expected capabilities:

- `visit(path)` for browser-capable environments
- `request(path)` for fetchable/server environments
- `import(id)` for runnable environments
- receipt evidence for transforms, module graph invalidation, plugin hooks,
  HMR payloads, errors, and environment lifecycle

The type model should autocomplete known environment names and capabilities
without blocking dynamic projects.

## Browser Alias

`browser` is an ergonomic alias for the default browser/client environment.

In a normal Vite app:

```ts
browser === environment.client;
```

(Assertions need no alias: `expect.edit` names environments by their real Vite
names, and the receipt records which environment the `browser` alias resolved
to.)

If the project names its browser-capable environment differently, Async Witness should
resolve `browser` to that environment and record the alias target in the
receipt.

Good common-path API:

```ts
const page = await browser.visit('/demo');
```

Equivalent explicit API:

```ts
const page = await environment.client.visit('/demo');
```

`browser` should not become a generic browser-control bucket. It should not own
core APIs like `browser.storage`, `browser.http`, or arbitrary network mocking.
Those may exist later as adapters or escape hatches, but the MVP meaning of
`browser` is:

```text
the project's default browser-capable Vite environment
```

## Project API

`project` owns project files and reversible edits.

The API should model developer edits, not low-level patch plumbing. Most Vite QA
scripts ask:

```text
When this project edit is saved, what does Vite do?
```

Preferred shape:

```ts
const change = await project.edit('src/message.ts', {
	replace: ['before', 'after'],
});

await expect.edit(change, {
	client: { hmr: 'accepted' },
});
```

Config edits should be just as direct:

```ts
const change = await project.edit.config({
	replace: ['oldPlugin()', 'newPlugin()'],
});

await expect.edit(change, { server: 'restarted' });
```

Core operations:

```ts
await project.edit('src/message.ts', { replace: ['before', 'after'] });
await project.edit('src/message.ts', (code) => code.replace('before', 'after'));
await project.edit.create('src/new-style.css', '.message { color: green; }');
await project.edit.remove('src/old-style.css');
await project.edit.copy('src/message.ts', 'edits/message.after.ts');
await project.edit.config({ replace: ['oldPlugin()', 'newPlugin()'] });
await project.read('dist/manifest.json');
await project.exists('dist/client/index.html');
```

Recommended type shape:

```ts
type ProjectApi = {
	edit: EditApi;
	read(path: Known<ProjectTypes['files']>): Promise<string>;
	exists(path: Known<ProjectTypes['files']>): Promise<boolean>;
};

type EditApi = {
	(path: Known<ProjectTypes['files']>, change: EditChange): Promise<EditReceipt>;
	(
		label: string,
		changes: Partial<Record<Known<ProjectTypes['files']>, EditChange>>,
	): Promise<EditReceipt>;
	create(path: Known<ProjectTypes['files']>, contents: string): Promise<EditReceipt>;
	remove(path: Known<ProjectTypes['files']>): Promise<EditReceipt>;
	copy(
		path: Known<ProjectTypes['files']>,
		from: Known<ProjectTypes['files']>,
	): Promise<EditReceipt>;
	config(change: EditChange): Promise<EditReceipt>;
};

type EditChange =
	| { replace: [from: string | RegExp, to: string] }
	| ((code: string) => string)
	| { create: string }
	| { remove: true }
	| { copyFrom: string };
```

Edit behavior:

- edit files relative to the Vite project root
- attach Vite/environment observation before writing to disk
- write files with editor-like semantics that trigger real watcher events
- record before/after diff metadata in the receipt
- restore files after the box finishes
- mark the receipt if restoration fails
- allow edits before server start, during dev, or between build and preview
- correlate environment HMR, invalidation, reload, restart, console, page, and
  artifact events to the edit that caused them

Avoid happy-path APIs such as `project.file(...).replace(...)` or
`project.config().replace(...)`. They add ceremony without making the causal
question clearer.

## Pipeline API

`pipeline` controls dev/build/preview lifecycle when a box needs explicit
control.

Async Witness may auto-start or attach to a dev server for simple `browser.visit(...)`
boxes, but explicit pipeline operations should be available:

```ts
await pipeline.dev();
const build = await pipeline.build();
const preview = await pipeline.preview(build);
```

Implementation expectations:

- `pipeline.dev()` uses Vite `createServer(...)`
- dev environment evidence comes from Vite `server.environments`
- `pipeline.build()` uses Vite 8 `createBuilder(...)` when appropriate and
  falls back only for compatibility/simple cases
- build evidence comes from `builder.environments`
- `pipeline.preview()` uses Vite `preview(...)`

Calling `pipeline.build()` does not mean Async Witness manually builds anything. It
means "ask Vite to run the user's build pipeline and preserve the evidence."

Optional config overlays should be possible without editing files:

```ts
await pipeline.dev({
	config(config) {
		return {
			...config,
			define: {
				...config.define,
				__WITNESS_VARIANT__: JSON.stringify('debug'),
			},
		};
	},
});
```

Use `project.edit.config(...)` when the box specifically needs to prove a
config-file edit or restart.

## Expect API

Async Witness should expose one assertion object: `expect`.

Do not split proving across `should` options on edits, `assert.dom`,
`assert.vite`, and ad hoc assertion helpers. Do not make callable
`expect(subject)` the main style.

The core design rule (user directive 2026-06-10): **an assertion is a partial
receipt**. The author declares the outcome they expect as data, in the same
vocabulary the receipt records, and Async Witness diffs expectation against evidence.
Method-per-fact assertion grammars (`hotUpdate`, `noFullReload`, `invalidated`,
`notInvalidated`, `customPayload`, `cleanConsole`, `noNavigations`) were
rejected as unpredictable: authors cannot guess method names, negation hides in
`no*`/`not*`/`clean*` prefixes, and `customPayload` leaks Vite's wire format.

Namespaces:

- `expect.edit(change, expectation, wait?)` — the only edit/HMR assertion
- `expect.interaction(interaction, expectation, wait?)` — the page's reaction
  to one interaction, the same shape as `expect.edit` for page input
- `expect.page.*` — DOM waits plus one declarative `outcome` check
- `expect.build.*`, `expect.artifact.*` — build evidence
- `expect.html.*`, `expect.response.*` — request evidence
- `expect.performance.*` — reserved for performance receipts

Rejected core namespaces:

- `expect.browser.*` / `expect.environment.<name>.*` (method-grammar
  assertions; superseded by `expect.edit`)
- `expect.pipeline.*` (folded into `expect.edit`'s `server` key)
- `expect.edit.*` as a method namespace (`expect.edit` is a callable, not a
  bucket of methods)
- `expect.vite.*`
- `expect.view.*`

### `expect.edit`

One call describes the whole expected reaction to one edit, across every
environment the author cares about:

```ts
const page = await browser.visit('/demo');
const change = await project.edit('src/message.ts', {
	replace: ['before', 'after'],
});

await expect.edit(change, {
	client: {
		hmr: 'accepted',
		invalidated: ['/src/message.ts'],
	},
	ssr: { invalidated: [] },
});
await expect.page.text(page, '#message', 'after');
```

Async Witness waits until every named environment settles its reaction, then diffs
the expectation against the recorded outcome and reports **all** mismatches at
once, with the receipt path.

Expectation vocabulary (identical to the receipt's `EnvironmentEditOutcome`):

- `hmr: 'accepted' | 'full-reload' | 'none'` — how the environment reacted.
  `'accepted'` means an HMR update was applied with no full reload;
  `'full-reload'` means the environment reloaded (browser document or server
  module runner); `'none'` means the environment observed the change and did
  nothing.
- `invalidated: string[]` — module paths that must be among the invalidated
  modules (suffix matching). `invalidated: []` asserts nothing was
  invalidated.
- `messages: string[]` — names of framework hot-channel messages that must
  have been broadcast (for example `'qwik:hmr'`). This replaces the rejected
  `customPayload` wording: authors think "the framework sent its own HMR
  message", not "a custom payload arrived".
- Naming an environment implies `error: null` (fail closed). Expecting an
  error is explicit: `error: { plugin: 'debug-plugin' }`.
- Omitted field: don't care. Omitted environment: not asserted, still
  recorded.
- Escape hatch: an environment value may be a predicate
  `(outcome) => boolean | Promise<boolean>` for evidence checks the
  vocabulary cannot express. Document as advanced; never in first examples.

Pipeline reactions use the reserved top-level `server` key, so config and
env-file edits are asserted in the same call:

```ts
const change = await project.edit.config({
	replace: ['oldPlugin()', 'newPlugin()'],
});

await expect.edit(change, { server: 'restarted' });
```

A Vite environment literally named `server` is a documented limitation; assert
it via the predicate escape hatch.

### `expect.page`

DOM waits stay fluent — they are genuinely "wait until X" operations:

```ts
await expect.page.text(page, '#message', 'after');
await expect.page.exists(page, '[data-cart-count]');
await expect.page.count(page, '.todo-row', 3);
await expect.page.visible(page, 'dialog');
await expect.page.computedStyle(page, 'h1', { color: 'rgb(0, 128, 0)' });
await expect.page.attribute(page, 'p', 'data-hmr', 'witness-attr');
await expect.page.attribute(page, 'button', 'q-e:click', null); // null = absent
await expect.page.bodyText(page, { contains: 'after' });
await expect.page.bodyText(page, { notContains: 'before' });
await expect.page.clean(page); // no reloads, console/page errors, or failed requests
```

Negation is always an option value (`null`, `notContains`), never a method
name.

Recorded page health is one declarative check, mirroring the receipt's page
record:

```ts
await page.trackEvents('qHmr');
// ... act ...
await expect.page.outcome(page, {
	navigations: 0,
	consoleErrors: 0,
	failedRequests: 0,
	events: { qHmr: { atLeast: 1 } },
});
```

Witness also injects a Vite-transformed browser helper for dev pages. Track
`witness:vite-hmr` to assert browser-side Vite lifecycle events such as
`vite:beforeUpdate`, `vite:afterUpdate`, and `vite:beforeFullReload`:

```ts
await page.trackEvents('witness:vite-hmr');
// ... edit ...
await expect.page.outcome(page, {
	events: {
		'witness:vite-hmr': { atLeast: 1, detailIncludes: '"event":"vite:beforeUpdate"' },
	},
});
```

For HMR state-continuity bugs, put the page in non-default state first, edit the
child module, and assert exact counts plus a restored live handler. For SSR,
also assert the server-rendered response before visiting the page:

```ts
const response = await environment.client.fetch('/');
await expect.response.matches(response, { contains: 'data-ssr-rendered="true"' });
await page.click('[data-play-toggle]');
await expect.page.attribute(page, '[data-player-root]', 'data-playing', 'true');
// ... remove and restore the child button ...
await expect.page.count(page, '[data-play-toggle]', 1);
await page.click('[data-play-toggle]');
await expect.page.attribute(page, '[data-player-root]', 'data-playing', 'false');
await expect.page.clean(page);
```

Beyond `click`, the same minimal-interaction contract covers the other ways a
user makes UI state — typing, hovering, and key presses. Selector-string in,
receipt evidence out, assertions stay in `expect.page.*`:

```ts
// Reach form-made state; typed text is redacted in receipts by default
// (textLength stays honest), and password fields are always redacted.
await page.type('#email', 'user@example.com', { redact: false });
await expect.page.attribute(page, '#email', 'data-validated', 'true');

// Reach :hover-revealed state.
await page.hover('[data-menu-trigger]');
await expect.page.visible(page, '[data-menu]');

// Reach keyboard-made state, chords included.
await page.press('#editor', 'Enter', { modifiers: ['Meta'] });
await expect.page.attribute(page, '#editor', 'data-submitted', 'true');

// Reach pointer-drag-made state (pointer events; native HTML5 DnD is not
// driven by synthetic input) and scrolled state (wheel semantics, with an
// event-driven confirmation that something actually scrolled).
await page.drag('#card-3', '#top-slot');
await expect.page.attribute(page, '#list', 'data-order', '3,1,2');
await page.scroll('#feed', { y: 400 });
await expect.page.attribute(page, '#feed', 'data-scroll-top');

// Recorded interaction counts are themselves assertable evidence.
await expect.page.outcome(page, { interactions: { drag: 1, scroll: 1 } });
```

Every interaction lands in `pages[].interactions` under the driver witness with
its selector and timestamp — an interaction that leaves no receipt evidence is
not part of this surface.

### `expect.interaction`

Judging an app the way an impatient person does means asking what the page
did after each press, not only whether the final DOM is right. Every page verb
(`click`, `type`, `hover`, `press`, `drag`, `scroll`, and `reload`) returns the
interaction it performed. `expect.interaction` takes that value and declares
the reaction, exactly as `expect.edit` takes an edit:

```ts
const press = await page.click('#save');
await expect.interaction(press, {
	documentReplaced: false, // an in-page change, not a full reload
	requests: { url: '/api/save', method: 'POST', exactly: 1 },
	duplicateRequests: 0,
	layoutShift: { atMost: 0.05 },
	nextPaintMs: { atMost: 200 },
	settledMs: { atMost: 1000 },
	longTasks: 0,
});

// "opening this sends none to /api/jobs"
const open = await page.click('[data-open-panel]');
await expect.interaction(open, { requests: { url: '/api/jobs', exactly: 0 } });
```

Witness waits (bounded) until the page settles, then diffs the expectation
against the recorded reaction and reports every mismatch at once. Vocabulary
(identical to the receipt's `reaction` block):

- `documentReplaced: boolean` — whether a new document loaded (a full reload
  or a link to another page). In-page `pushState` and hash changes do not count.
- `navigations` — main-frame navigations the interaction caused, in-page ones
  included.
- `requests` — requests that started in the interaction's window. A number is
  an exact count; the object form filters by `url` (contains) and `method`;
  a list applies every entry.
- `duplicateRequests` — how many distinct method + URL pairs were requested
  more than once.
- `layoutShift: { atMost }` — the summed layout-shift score of shifts that
  moved anything outside the pressed element. A shift whose sources include
  both the pressed element and something outside it counts in full; the
  browser does not split one shift's score between its sources.
- `nextPaintMs: { atMost }` — from the first input event to the first paint
  after the last input event of the interaction was handled. A reload has no
  input events, so its value is null.
- `settledMs: { atMost }` — from dispatch to the last DOM change or request
  end before the page stayed quiet (no DOM change, no request start or end, no
  ordinary request pending) for the quiet period, 500ms by default
  (`{ quietMs }` in the wait options). Event streams and websockets stay open
  by design and never block settling. Null means the page never settled
  before the next interaction or the timeout.
- `longTasks` — main-thread tasks of 50ms or longer during the reaction.

Count fields share one form: a plain number means exactly; the object form
combines `exactly`, `atMost`, and `atLeast`. Budget fields take `{ atMost }`.

The reaction window opens when input dispatch starts (after the verb's
actionability probe) and closes when the page settles or the next interaction
starts. Requests are placed by the time the browser started them, not when
the report arrived. When a box presses again before the page reacted to the
previous press, requests the first press causes late land in the second
press's window; settle each press with `expect.interaction` when attribution
matters. Interactions never asserted still get a `reaction`, judged on what was
recorded when the box ended.

### Open connections

Event streams and websockets the page opens land in `pages[].connections`
with when each opened and closed. A document replacement closes them all.
`expect.page.outcome` counts the ones still open, leaving out Vite's own HMR
websocket; it first lets the page settle after the last interaction, because
the browser reports a new stream after the page code that opened it ran:

```ts
for (let step = 0; step < 10; step++) {
	await page.click('[data-next]');
}
await expect.page.outcome(page, {
	openConnections: { kind: 'event-stream', url: '/api/events', atMost: 1 },
});
```

### Persistence across reload

Every DOM wait accepts `afterReload: true`: the page reloads first, then the
wait runs. "The status survives a refresh" is one line:

```ts
await page.click('#save');
await expect.page.text(page, '#status', 'saved');
await expect.page.text(page, '#status', 'saved', { afterReload: true });
```

The reload is recorded as a `reload` interaction, and like every reload after
the visit it counts in `navigations`.

### Sweeping a page's controls

`page.controls()` reads the page's accessibility tree and returns each
interactive control with its role, accessible name, disabled state, and a
selector the page verbs accept, so a box can visit every button on a page:

```ts
const buttons = await page.controls({ role: 'button' });
for (const button of buttons.filter((control) => !control.disabled)) {
	const press = await page.click(button.selector);
	await expect.interaction(press, { documentReplaced: false });
}
```

Without a role, it returns every interactive role (buttons, links, form
fields, tabs, menu items, options, and similar). Each call is recorded on the
timeline as `page controls listed` under the driver witness.

Build and artifact assertions:

```ts
const build = await pipeline.build();
const manifest = await build.artifact('dist/client/.vite/manifest.json');

await expect.build.environment(build, 'client');
await expect.build.artifact(build, 'dist/client/index.html');
await expect.artifact.json(manifest, (json) => Object.keys(json).length > 0);
```

The canonical leakage check is a build-output scan that reads as a sentence —
one call, every file and string hit reported at once (user directive
2026-06-10: repeated per-string `notContains` calls were rejected as
unreadable):

```ts
await expect.build.forbids(build, ['node:fs', 'process.cwd'], {
	files: 'dist/worker/**', // optional; defaults to every text artifact
});
```

Per-file checks take fragment arrays so one call covers mixed expectations:

```ts
await expect.artifact.text(build, 'dist/index.html', {
	contains: ['q:container="paused"', 'q:manifest-hash='],
	notContains: ['qHmr'],
});
```

## Environment Evidence Model

Each project edit should produce a normalized receipt model per environment.

Sketch:

```ts
type EnvironmentEditOutcome = {
	name: string;
	kind: 'browser' | 'server' | 'worker' | 'custom';
	hmr: 'accepted' | 'full-reload' | 'none';
	restart: boolean;
	error: null | ViteErrorEvidence;
	invalidated: ViteModuleEvidence[];
	updates: ViteUpdateEvidence[];
	messages: ViteHotMessageEvidence[]; // framework hot-channel broadcasts
	plugins: VitePluginEvidence[];
};
```

The `hmr` field is the headline classification and uses the exact words the
assertion vocabulary uses; the raw `updates`, `messages`, and reload payloads
stay recorded underneath it.

The receipt should preserve low-level Vite details:

- websocket payloads: `update`, `full-reload`, `custom`, `error`
- client events: `vite:beforeUpdate`, `vite:afterUpdate`,
  `vite:beforeFullReload`, `vite:invalidate`, `vite:error`
- `hotUpdate` and compatibility `handleHotUpdate` plugin hooks
- module graph invalidation and accepted HMR boundaries
- plugin names, order, transforms, middleware, and virtual modules
- config dependency and env-file restart triggers
- dev/build/preview lifecycle facts

The author should normally write the outcome they expect, not the raw event
transport:

```ts
await expect.edit(change, {
	client: { hmr: 'accepted' },
});
```

## Typed Project Model

Async Witness should provide typed autocomplete from the user's resolved Vite config.

This requires a generated ambient type file. TypeScript cannot infer
runtime-resolved Vite facts from arbitrary `vite.config.*` code without running
Async Witness.

Example:

```ts
declare module '@async/witness' {
	interface WitnessProjectTypes {
		environments: 'client' | 'ssr' | 'rsc';
		browserEnvironment: 'client';
		files: 'src/App.tsx' | 'src/message.ts' | 'vite.config.ts';
		configFiles: 'vite.config.ts';
		artifacts: 'dist/index.html' | 'dist/.vite/manifest.json';
		routes: '/' | '/demo';
		plugins: 'vite:react-babel' | 'debug-plugin';
		modes: 'development' | 'production';
		env: 'VITE_API_URL';
	}
}
```

Use permissive literal unions:

```ts
type Known<T extends string> = T | (string & {});
```

Known values should come from:

- `resolvedConfig.environments`
- `server.environments` and `builder.environments` when available
- `resolvedConfig.root`, `configFile`, `configFileDependencies`, `envDir`, and
  `envPrefix`
- `resolvedConfig.plugins[].name`
- aliases, base, mode, command, server, preview, and build output settings
- discovered project files under the Vite root, respecting Vite filesystem
  allow/deny behavior
- build output conventions such as `outDir`, `assetsDir`, and manifest paths
- framework integrations that can expose route manifests

When a source is unavailable, the related API should gracefully fall back to
plain `string`.

## Examples

### Simple Route Visit

```ts
import { box } from '@async/witness';

export default box('dashboard route works', async ({ browser, expect, receipt }) => {
	const page = await browser.visit('/dashboard');

	await expect.page.text(page, 'h1', 'Dashboard');
	await receipt.capture('dashboard visited');
});
```

This is valid even without a source edit. The receipt should still include Vite
config, environment name, server URL, route, DOM, screenshot, console, and
network evidence.

### HMR

```ts
import { box } from '@async/witness';

export default box('message updates without reload', async ({ browser, project, expect }) => {
	const page = await browser.visit('/demo');

	const change = await project.edit('src/message.ts', {
		replace: ['before', 'after'],
	});

	await expect.edit(change, {
		client: { hmr: 'accepted' },
	});
	await expect.page.text(page, '#message', 'after');
});
```

The API should express the real question:

```text
Did this saved file change update the browser environment without a full reload?
```

### SSR Environment

```ts
import { box } from '@async/witness';

export default box('home SSR hydrates cleanly', async ({ environment, browser, expect }) => {
	const html = await environment.ssr.request('/');
	await expect.html.contains(html, '<main');

	const page = await browser.visit('/');
	await expect.page.visible(page, 'main');
	await expect.page.outcome(page, { consoleErrors: 0 });
});
```

### Environment Isolation

```ts
import { box } from '@async/witness';

export default box(
	'server edit does not reload browser',
	async ({ environment, project, expect }) => {
		await environment.ssr.request('/dashboard');

		const change = await project.edit('src/server-only.ts', {
			replace: ['before', 'after'],
		});

		await expect.edit(change, {
			ssr: { invalidated: ['/src/server-only.ts'] },
			client: { hmr: 'none', invalidated: [] },
		});
	},
);
```

### Config Change

```ts
import { box } from '@async/witness';

export default box(
	'vite config change reloads the plugin pipeline',
	async ({ browser, project, expect }) => {
		await browser.visit('/demo');

		const change = await project.edit.config({
			replace: ['debugPlugin({ enabled: false })', 'debugPlugin({ enabled: true })'],
		});

		await expect.edit(change, {
			server: 'restarted',
			client: (outcome) => outcome.plugins.some((p) => p.name === 'debug-plugin'),
		});

		const page = await browser.visit('/demo');
		await expect.page.exists(page, '[data-debug-plugin]');
	},
);
```

This is not naturally expressed as a Playwright-style `page` callback. It is a
Vite lifecycle box.

### Build And Preview

```ts
import { box } from '@async/witness';

export default box('built app visits dashboard', async ({ pipeline, expect }) => {
	const build = await pipeline.build();
	const manifest = await build.artifact('dist/client/.vite/manifest.json');

	await expect.build.artifact(build, 'dist/client/index.html');
	await expect.artifact.json(manifest, (json) => Object.keys(json).length > 0);

	const preview = await pipeline.preview(build);
	const page = await preview.browser.visit('/dashboard');

	await expect.page.text(page, 'h1', 'Dashboard');
});
```

Preview routes must stay local to the preview run.

### CSS And Asset Parity

```ts
import { box } from '@async/witness';

export default box('css module matches dev and preview', async ({ browser, pipeline, expect }) => {
	const devPage = await browser.visit('/styles');
	await expect.page.computedStyle(devPage, '#target', {
		color: 'rgb(0, 128, 0)',
	});

	const build = await pipeline.build();
	await expect.build.artifact(build, 'dist/client/index.html');

	const preview = await pipeline.preview(build);
	const previewPage = await preview.browser.visit('/styles');
	await expect.page.computedStyle(previewPage, '#target', {
		color: 'rgb(0, 128, 0)',
	});
	await expect.artifact.exists(build, 'dist/client/assets');
});
```

The question is:

```text
Did Vite transform, emit, and serve CSS/assets consistently in dev and preview?
```

### Resolver And Module Identity

```ts
import { box } from '@async/witness';

export default box(
	'workspace edit invalidates one module identity',
	async ({ browser, project, expect }) => {
		await browser.visit('/workspace-package');

		const change = await project.edit('packages/ui/src/message.ts', {
			replace: ['before', 'after'],
		});

		await expect.edit(change, {
			client: {
				hmr: 'accepted',
				invalidated: ['packages/ui/src/message.ts'],
				// no module resolved to two graph identities; [] = none,
				// following the invalidated: [] convention
				duplicatedModules: [],
			},
		});
	},
);
```

The question is:

```text
Did aliases, symlinks, and platform paths resolve to the intended Vite module?
```

### Plugin Hook And Artifact Integrity

```ts
import { box } from '@async/witness';

export default box('server manifest placeholder is replaced', async ({ pipeline, expect }) => {
	const build = await pipeline.build();

	await expect.build.pluginHook(build, 'manifest-plugin', 'writeBundle');
	await expect.artifact.text(build, 'dist/server/entry.js', {
		notContains: '__VITE_ASSETS_MANIFEST__',
	});
	await expect.artifact.json(build, 'dist/client/.vite/manifest.json', (json) => {
		return Object.keys(json).length > 0;
	});
});
```

The question is:

```text
Did the Vite plugin hook evidence and the emitted build output agree?
```

### Runtime Refactor Oracle

```ts
import { box } from '@async/witness';

export default box('worker build has no node runtime assumptions', async ({ pipeline, expect }) => {
	const build = await pipeline.build();

	await expect.build.forbids(build, ['node:fs', 'node:path', 'process.cwd'], {
		files: 'dist/worker/**',
	});

	const preview = await pipeline.preview(build);
	const page = await preview.browser.visit('/dashboard');

	await expect.page.outcome(page, { consoleErrors: 0 });
	await expect.page.text(page, 'h1', 'Dashboard');
});
```

The question is:

```text
After the refactor, does the actual Vite build and local preview route still
work without Node-only runtime assumptions?
```

This is an agent oracle. It should let Codex or CI distinguish "typecheck
passed" from "the target Vite runtime pipeline actually works."

### Performance Receipt

```ts
import { box } from '@async/witness';

export default box('large route reload budget', async ({ browser, receipt, expect }) => {
	const page = await browser.visit('/large-app');

	const load = await receipt.measure('reload large route', async () => {
		await page.reload();
	});

	await expect.performance.lessThan(load, 'durationMs', 500);
	await expect.performance.lessThan(load, 'requestCount', 300);
});
```

The question is:

```text
Did this Vite workflow stay within a local QA budget, and can the receipt show why?
```

## Network And State Adapters

Network and state control can be useful, but it should not define the MVP
surface.

Do not make the core model:

```ts
await http.get('/api/cart').json({ items: [] });
await browser.storage.local.set('auth', 'customer');
await visit('/checkout');
```

Those APIs make Async Witness look like a browser/network mocking tool. Vitest Browser
Mode and Playwright already cover much of that territory.

Future adapters may exist, but they should attach to an environment or framework
integration and appear as secondary capabilities. The receipt must make clear
whether an adapter affected browser requests, SSR/server requests, or both.

## Component Mounting

Component mounting should not be a core primitive in the MVP.

Mounting may become an escape hatch for tiny Vite plugin fixtures,
difficult-to-reach UI states, or transform/HMR reproduction cases. If it exists,
it should be explicitly secondary to real app routes and environment evidence.

## Browser Escape Hatch

An advanced browser handle may exist for cases Async Witness does not model yet:

```ts
const page = await browser.page();
await page.getByRole('button', { name: 'Save' }).click();
```

This should be documented as an escape hatch. The main API should keep Vite
pipeline questions readable without requiring users to script the browser
directly.

## Receipt API

Receipts should be automatic by default and extensible when users want named
checkpoints.

```ts
await receipt.capture('initial state');
await receipt.capture('after config restart');
receipt.note('Verified debug plugin is active after config edit.');
```

Automatic receipt events should include:

- selected box file and export
- Vite config path and resolved config summary
- generated project type model hash and source facts
- environment names and browser alias target
- config overlays and config-file edits
- dev/build/preview lifecycle events
- server URL and preview URL
- route, page, or environment request surface
- screenshots and DOM/HTML snapshots
- console and network errors
- file edits and restoration status
- environment HMR, full reload, invalidation, and restart events
- plugin evidence when available
- artifact checks
- build and preview output facts
- local performance metrics and measurement labels
- assertion results
- machine-readable summary for `--json`, CI, and AI agents
- implicated files, routes, environments, plugin hooks, artifacts, and failure
  events when a box fails

## Rejected Shapes

### No Global `visit`

Route visits should happen through the environment that owns the browser route:

```ts
await browser.visit('/demo');
await environment.client.visit('/demo');
```

Not:

```ts
await visit('/demo');
```

### No `expect.edit.*` Method Namespace

Edits do not react; environments react to edits. `expect.edit(change, ...)` is
a callable that _declares the expected environment reactions_ — it must not
grow assertion methods of its own.

Use:

```ts
await expect.edit(change, {
	client: { hmr: 'accepted' },
	ssr: { invalidated: ['/src/message.ts'] },
});
```

Not:

```ts
await expect.edit.hotUpdate(change);
```

(The per-environment method grammar `expect.browser.hotUpdate(change)` was
also rejected — user directive 2026-06-10; see the Expect API section.)

### No `vite.client` / `vite.ssr`

Environment names come from Vite config:

```ts
await environment.client.visit('/demo');
await environment.ssr.request('/demo');
```

Not:

```ts
await vite.client.visit('/demo');
await vite.ssr.request('/demo');
```

### No Storybook CSF Center

Storybook's API is optimized for a component catalog:

```ts
export default meta;
export const Default = { args: {} };
```

Async Witness should center the Vite pipeline:

```ts
export default box('state name', async ({ browser, expect }) => {
	const page = await browser.visit('/demo');
	await expect.page.visible(page, 'body');
});
```

### No Playwright-First Test Files

Playwright is excellent browser automation, but Async Witness should not put `page` at
the center:

```ts
test('works', async ({ page }) => {
	await page.goto('/demo');
});
```

Async Witness puts project edits and environment evidence at the center:

```ts
box('config change works', async ({ browser, project, expect }) => {
	const change = await project.edit.config(replacePluginConfig);

	await expect.edit(change, { server: 'restarted' });

	const page = await browser.visit('/demo');
	await expect.page.outcome(page, { consoleErrors: 0 });
});
```

## Open Questions

- How should Async Witness choose the default `browser` alias when multiple client-like
  environments exist?
- Which Vite environment capabilities can be inferred statically, and which
  must be discovered at runtime?
- How much plugin causality can the MVP capture without Vite core changes?
- Should `project.edit.config(...)` imply `expect.edit(change, { server: 'restarted' })`
  as a default expectation?
- Should config overlays be allowed in preview and build modes?
- Should raw browser access ship in MVP or wait until after the first
  HMR/config receipt MVP?
