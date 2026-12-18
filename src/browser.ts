import path from 'pathe';
import type { WitnessFileSystem } from './filesystem.ts';
import {
	asPageActivitySnapshot,
	computeInteractionReaction,
	DEFAULT_SETTLE_QUIET_MS,
	EMPTY_PAGE_ACTIVITY,
	isLongLivedResourceType,
	markInteractionExpression,
	pageActivityRecorderScript,
	readPageActivityExpression,
} from './page-activity.ts';
import type {
	HostNavigationActivity,
	HostRequestActivity,
	InteractionReaction,
	PageActivitySnapshot,
} from './page-activity.ts';

/**
 * Browser automation is a host capability, exactly like the filesystem:
 * library code never imports an automation driver itself. Hosts (the CLI bin,
 * test support) adapt a real driver — the owned CDP adapter at
 * `src/cli/browser-host.ts` in this repo — into this minimal surface and
 * inject it into `runBoxes()`.
 */
export type WitnessBrowser = {
	/** Driver/browser family name recorded in receipts, e.g. 'chromium'. */
	readonly name: string;
	launch(options: BrowserLaunchOptions): Promise<WitnessBrowserSession>;
	/**
	 * Marks every pooled browser unusable so the next launch starts a fresh
	 * one. The runner calls it when a box or a teardown step stalls, because
	 * the browser it was talking to may be the reason.
	 */
	discardAll?(): void;
};

/**
 * The page could not answer: its renderer crashed, or its main thread did not
 * reply within the adapter's bound. Assertions report it instead of treating
 * it as "the condition is not true yet".
 */
export class PageUnansweredError extends Error {
	override readonly name = 'PageUnansweredError';
}

export type BrowserLaunchOptions = {
	headless: boolean;
};

export type WitnessBrowserSession = {
	newPage(): Promise<WitnessBrowserPage>;
	close(): Promise<void>;
};

export type BrowserConsoleMessage = {
	/** Console method level: 'log', 'warning', 'error', ... */
	level: string;
	text: string;
};

export type BrowserPageError = {
	message: string;
};

export type BrowserRequestFailure = {
	url: string;
	method: string;
	reason: string | null;
};

export type BrowserNetworkConditions = {
	readonly offline?: boolean;
	/** CDP Network.emulateNetworkConditions latency, in milliseconds. */
	readonly latencyMs: number;
	/** CDP expects bytes per second, not bits per second. Use -1 to disable. */
	readonly downloadThroughputBytesPerSecond: number;
	/** CDP expects bytes per second, not bits per second. Use -1 to disable. */
	readonly uploadThroughputBytesPerSecond: number;
	readonly connectionType?:
		| 'none'
		| 'cellular2g'
		| 'cellular3g'
		| 'cellular4g'
		| 'bluetooth'
		| 'ethernet'
		| 'wifi'
		| 'wimax'
		| 'other';
};

export type BrowserNetworkRequest = {
	readonly url: string;
	readonly method: string;
	readonly resourceType: string | null;
	/** CDP monotonic timestamp in milliseconds. Relative ordering is stable. */
	readonly startTimeMs: number;
	readonly responseTimeMs: number | null;
	readonly endTimeMs: number | null;
	readonly durationMs: number | null;
	readonly status: number | null;
	readonly mimeType: string | null;
	readonly encodedDataLength: number | null;
	readonly failedReason: string | null;
	readonly initiatorType: string | null;
	/** Script frames that started the request, async parents included (at most 12). */
	readonly initiatorStack: readonly string[] | null;
};

/** When an input verb started dispatching, after its actionability probe resolved. */
export type InputDispatch = {
	/** Host epoch milliseconds taken just before the first input command. */
	dispatchedAt: number;
};

/** One request starting or finishing, reported in arrival order. */
export type BrowserRequestActivity = {
	phase: 'started' | 'finished';
	requestId: string;
	url: string;
	method: string;
	/** CDP resource type, for example 'Fetch', 'EventSource', or 'WebSocket'. */
	resourceType: string | null;
	/** WebSocket subprotocol from the handshake, when one was requested. */
	protocol?: string;
	/**
	 * Epoch milliseconds when the browser says this happened. Reports can
	 * arrive late (an event stream's often lands after the next input), so
	 * this, not arrival time, places the request in the right interaction.
	 */
	at?: number;
};

/** An interactive control found in the page's accessibility tree. */
export type PageControl = {
	role: string;
	/** The accessible name, empty when the control has none. */
	name: string;
	/** A CSS selector that matches exactly this element, usable with the page verbs. */
	selector: string;
	disabled: boolean;
};

export type WitnessBrowserPage = {
	goto(url: string): Promise<void>;
	reload(): Promise<InputDispatch>;
	/** Runs the script in every new document of this page before its own scripts. */
	addInitScript(source: string): Promise<void>;
	/** Full serialized HTML of the current DOM. */
	content(): Promise<string>;
	/** Writes a PNG screenshot to the given absolute path. */
	screenshot(filePath: string): Promise<void>;
	/** Evaluates a JS expression in the page; the result must be JSON-serializable. */
	evaluate(expression: string): Promise<unknown>;
	/** Event-driven bounded wait until the expression evaluates truthy. */
	waitForExpression(expression: string, timeoutMs: number): Promise<void>;
	/** Clicks the first element matching the selector, waiting (bounded) for it to be actionable. */
	click(selector: string, timeoutMs: number): Promise<InputDispatch>;
	/**
	 * Focuses the first writable element matching the selector and types text
	 * into it. Reports whether the target was a password field so evidence
	 * recording can force redaction.
	 */
	type(
		selector: string,
		text: string,
		options: { clear: boolean; keyEvents: boolean },
		timeoutMs: number,
	): Promise<{ passwordField: boolean } & InputDispatch>;
	/** Moves the pointer over the first actionable element matching the selector. */
	hover(selector: string, modifiers: number, timeoutMs: number): Promise<InputDispatch>;
	/** Focuses the element and dispatches one key (optionally chorded) to it. */
	press(
		selector: string,
		key: string,
		modifiers: number,
		timeoutMs: number,
	): Promise<InputDispatch>;
	/** Pointer drag from a source element to a target element or coordinates. */
	drag(
		from: string,
		to: string | { x: number; y: number },
		steps: number,
		timeoutMs: number,
	): Promise<InputDispatch>;
	/** Wheel (or compositor-gesture) scroll at an element or the viewport. */
	scroll(
		target: string | null,
		deltaX: number,
		deltaY: number,
		gesture: boolean,
		timeoutMs: number,
	): Promise<InputDispatch>;
	/** Interactive controls from the accessibility tree whose role is in `roles`. */
	controls(roles: readonly string[]): Promise<PageControl[]>;
	onConsoleMessage(listener: (message: BrowserConsoleMessage) => void): void;
	onPageError(listener: (error: BrowserPageError) => void): void;
	onRequestFailed(listener: (request: BrowserRequestFailure) => void): void;
	onNetworkRequest(listener: (request: BrowserNetworkRequest) => void): void;
	/** Every request start and finish, long-lived event streams and websockets included. */
	onRequestActivity(listener: (activity: BrowserRequestActivity) => void): void;
	emulateNetwork(conditions: BrowserNetworkConditions): Promise<void>;
	clearNetworkEmulation(): Promise<void>;
	/**
	 * Fires on every main-frame navigation (reloads included). `document`
	 * means a new document loaded; `same-document` means history.pushState or
	 * a hash change inside the current document.
	 */
	onNavigated(listener: (url: string, kind: 'document' | 'same-document') => void): void;
	close(): Promise<void>;
};

/** A screenshot + DOM/HTML snapshot pair, referenced relative to the run directory. */
export type PageSnapshot = {
	label: string;
	/** Run-dir-relative PNG path, or null when the screenshot could not be taken. */
	screenshot: string | null;
	/** Run-dir-relative HTML snapshot path. */
	html: string;
};

/** A main-frame navigation observed after the initial page load. */
export type PageNavigation = {
	url: string;
	at: string;
	/** 'document' = a new document loaded; 'same-document' = pushState or a hash change. */
	kind: 'document' | 'same-document';
};

/** A long-lived connection the page opened: an event stream or a websocket. */
export type PageConnection = {
	kind: 'event-stream' | 'websocket';
	url: string;
	openedAt: string;
	/** null while the connection is still open. */
	closedAt: string | null;
	/** True for Vite's own HMR websocket, which connection counts leave out. */
	viteHmr?: true;
};

/** A chord modifier key, recorded by name in page evidence. */
export type KeyModifier = 'Alt' | 'Control' | 'Meta' | 'Shift';

/** CDP Input-domain modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. */
const KEY_MODIFIER_BITS: Record<KeyModifier, number> = {
	Alt: 1,
	Control: 2,
	Meta: 4,
	Shift: 8,
};

function keyModifierMask(modifiers: readonly KeyModifier[] | undefined): number {
	let mask = 0;
	for (const modifier of modifiers ?? []) {
		mask |= KEY_MODIFIER_BITS[modifier];
	}
	return mask;
}

/** How many characters of typed text `redact: false` may record verbatim. */
const RECORDED_TEXT_CAP = 512;

/** One user-style interaction a box performed on the page. */
export type PageInteraction = PageInteractionAction & {
	/** Stable id, for example 'page-1:interaction-2'. */
	id: string;
	/** What the page did in response; filled when the reaction settles or the box ends. */
	reaction?: InteractionReaction;
};

type PageInteractionAction =
	| { kind: 'click'; selector: string; at: string }
	| { kind: 'reload'; at: string }
	| {
			kind: 'type';
			selector: string;
			at: string;
			/** Always recorded, redacted or not: the honest length of the typed text. */
			textLength: number;
			redacted: boolean;
			/** Present only with `redact: false`; capped at RECORDED_TEXT_CAP chars. */
			text?: string;
			truncated?: boolean;
	  }
	| { kind: 'hover'; selector: string; at: string }
	| { kind: 'press'; selector: string; key: string; modifiers: KeyModifier[]; at: string }
	| { kind: 'drag'; selector: string; to: string | { x: number; y: number }; at: string }
	| { kind: 'scroll'; deltaX: number; deltaY: number; at: string; selector?: string };

/** One tracked custom DOM event observed in the page. */
export type TrackedPageEvent = {
	/** ISO timestamp taken inside the page when the event fired. */
	at: string;
	/** JSON-serializable copy of `event.detail` (null when absent). */
	detail: unknown;
};

/** Receipt evidence for one visited page. */
export type PageRecord = {
	id: string;
	route: string;
	environment: string;
	surface: 'dev' | 'preview';
	url: string;
	consoleMessages: BrowserConsoleMessage[];
	pageErrors: BrowserPageError[];
	failedRequests: BrowserRequestFailure[];
	networkRequests: BrowserNetworkRequest[];
	snapshots: PageSnapshot[];
	/** Main-frame navigations after the initial load; empty proves no reload. */
	navigations: PageNavigation[];
	/** Per event name, every occurrence observed since trackEvents(name). */
	trackedEvents: Record<string, TrackedPageEvent[]>;
	/** Interactions the box performed on this page (click/type/hover/press/drag/scroll/reload), in order. */
	interactions: PageInteraction[];
	/** Event streams and websockets the page opened, with when each closed. */
	connections: PageConnection[];
};

/**
 * Returned by every page interaction verb. Pass it to
 * `expect.interaction(...)` to assert what the page did in response.
 */
export type InteractionReceipt = {
	readonly id: string;
	readonly page: string;
	readonly kind: PageInteraction['kind'];
	readonly at: string;
};

/** Which controls `page.controls()` returns. */
export type PageControlsOptions = {
	/** Accessibility roles to include. Defaults to every interactive role. */
	role?: string | string[];
};

/**
 * The box-facing page handle returned by `browser.visit(...)` and
 * `preview.browser.visit(...)`. Intentionally small: assertions go through
 * `expect.page.*`, not through a Playwright-style page object.
 */
export type PageHandle = {
	readonly route: string;
	readonly environment: string;
	readonly url: string;
	/**
	 * Reloads the page and waits for its load event. Recorded as a 'reload'
	 * interaction, so `expect.interaction` can check what the reload did.
	 */
	reload(): Promise<InteractionReceipt>;
	content(): Promise<string>;
	/**
	 * Lists the interactive controls in the page's accessibility tree, each
	 * with a selector the other verbs accept, so a box can visit every button
	 * on a page. Recorded as page evidence.
	 */
	controls(options?: PageControlsOptions): Promise<PageControl[]>;
	/** Completed browser network requests observed through CDP. */
	networkRequests(): Promise<BrowserNetworkRequest[]>;
	/** Applies CDP network emulation before a navigation or interaction. */
	emulateNetwork(conditions: BrowserNetworkConditions): Promise<void>;
	/** Clears CDP network emulation for this page. */
	clearNetworkEmulation(): Promise<void>;
	/**
	 * Clicks the first element matching the selector, waiting (bounded,
	 * event-driven) for it to become actionable. The minimal interaction
	 * primitive for reaching a user-made UI state — for example clicking a
	 * counter to a known count before an HMR edit. Each click is recorded as
	 * page evidence; assertions stay in `expect.page.*`.
	 */
	click(selector: string, options?: { timeoutMs?: number }): Promise<InteractionReceipt>;
	/**
	 * Focuses the first writable element matching the selector (bounded,
	 * event-driven) and types text into it — the interaction primitive for
	 * reaching form-made UI state before an edit. By default the typed text is
	 * redacted in page evidence (`textLength` stays honest); `redact: false`
	 * records it verbatim, except into password fields, which are always
	 * redacted. `keyEvents: false` inserts the text in one editing operation
	 * without key events. Assertions stay in `expect.page.*`.
	 */
	type(
		selector: string,
		text: string,
		options?: { clear?: boolean; keyEvents?: boolean; redact?: boolean; timeoutMs?: number },
	): Promise<InteractionReceipt>;
	/**
	 * Moves the pointer over the first actionable element matching the
	 * selector, so `:hover`-revealed state becomes reachable. Each hover is
	 * recorded as page evidence; assertions stay in `expect.page.*`.
	 */
	hover(
		selector: string,
		options?: { modifiers?: KeyModifier[]; timeoutMs?: number },
	): Promise<InteractionReceipt>;
	/**
	 * Focuses the element and presses one key, optionally chorded with
	 * modifiers (for example `press('#form', 'Enter', { modifiers: ['Meta'] })`).
	 * Each press is recorded as page evidence; assertions stay in
	 * `expect.page.*`.
	 */
	press(
		selector: string,
		key: string,
		options?: { modifiers?: KeyModifier[]; timeoutMs?: number },
	): Promise<InteractionReceipt>;
	/**
	 * Pointer drag from a source element to a target element or fixed
	 * viewport coordinates, with interpolated intermediate moves (drag
	 * libraries only track after movement past a threshold; `steps` defaults
	 * to 4). Native HTML5 drag-and-drop (`draggable="true"`) is not driven by
	 * synthetic pointer events and is not covered. Each drag is recorded as
	 * page evidence; assertions stay in `expect.page.*`.
	 */
	drag(
		from: string,
		to: string | { x: number; y: number },
		options?: { steps?: number; timeoutMs?: number },
	): Promise<InteractionReceipt>;
	/**
	 * Scrolls by wheel deltas (DOM sign: positive y scrolls down) at the
	 * first element matching the selector, or the viewport for `null`. The
	 * driver confirms — event-driven — that something actually scrolled.
	 * `gesture: true` uses a real compositor gesture with momentum instead of
	 * one wheel frame. Each scroll is recorded as page evidence; assertions
	 * stay in `expect.page.*`.
	 */
	scroll(
		target: string | null,
		delta: { x?: number; y?: number },
		options?: { gesture?: boolean; timeoutMs?: number },
	): Promise<InteractionReceipt>;
	/**
	 * Starts counting custom DOM events (for example a framework's HMR event)
	 * in the live page. Observed events land in the page receipt evidence and
	 * are asserted with `expect.page.event(page, name, { atLeast })`.
	 * Tracking is per-document: a full reload discards in-page listeners,
	 * which `navigations` evidence makes visible.
	 */
	trackEvents(...eventNames: string[]): Promise<void>;
};

export type BrowserVisitOptions = {
	/** Applies CDP network emulation before the initial navigation. */
	readonly networkConditions?: BrowserNetworkConditions;
};

export type VisitArgs = {
	baseUrl: string;
	route: string;
	environment: string;
	surface: 'dev' | 'preview';
	options?: BrowserVisitOptions;
};

export type BrowserEvidenceRuntime = {
	readonly pages: PageRecord[];
	visit(args: VisitArgs): Promise<PageHandle>;
	/** Snapshots every open page under the given label (used by receipt.capture). */
	captureOpenPages(label: string): Promise<void>;
	closeAll(): Promise<void>;
};

/** The span of page activity one interaction answers for. */
type InteractionWindow = {
	record: PageInteraction;
	/** Host epoch ms when the input dispatch started. */
	startedAt: number;
	/** Page epoch ms from the in-page mark; bounds how much activity is read back. */
	markedAt: number | null;
	/** Host epoch ms when the next interaction started, which closes this window. */
	closedAt: number | null;
	/** In-page activity read just before the next interaction, kept in case it replaces the document. */
	activityAtClose: PageActivitySnapshot | null;
};

type PageDriver = {
	page: WitnessBrowserPage;
	record: PageRecord;
	requests: HostRequestActivity[];
	navigations: HostNavigationActivity[];
	windows: InteractionWindow[];
	/** Woken on every request or navigation, so settle waits react to activity. */
	activityWaiters: Set<() => void>;
	recordReaction(window: InteractionWindow, reaction: InteractionReaction): void;
};

/** Links a public PageHandle back to its driver without exposing it to boxes. */
const pageDrivers = new WeakMap<PageHandle, PageDriver>();

/** Links an InteractionReceipt back to its page driver and window. */
const interactionWindows = new WeakMap<
	InteractionReceipt,
	{ driver: PageDriver; window: InteractionWindow }
>();

export function getPageDriver(handle: PageHandle, context: string): PageDriver {
	const driver = pageDrivers.get(handle);
	if (driver === undefined) {
		throw new Error(
			`${context} needs a page returned by browser.visit(...) or preview.browser.visit(...).`,
		);
	}
	return driver;
}

export function getInteractionWindow(
	receipt: InteractionReceipt,
	context: string,
): { driver: PageDriver; window: InteractionWindow } {
	const entry = interactionWindows.get(receipt);
	if (entry === undefined) {
		throw new Error(
			`${context} needs the value a page verb returned, for example \`const press = await page.click('#save')\`.`,
		);
	}
	return entry;
}

async function readPageActivity(driver: PageDriver, since: number): Promise<PageActivitySnapshot> {
	try {
		return asPageActivitySnapshot(
			await driver.page.evaluate(readPageActivityExpression(since)),
		);
	} catch {
		// Mid-navigation or closing: the new document has nothing for this window yet.
		return EMPTY_PAGE_ACTIVITY;
	}
}

function reactionFor(
	driver: PageDriver,
	window: InteractionWindow,
	liveActivity: PageActivitySnapshot,
	quietMs: number,
	now: number,
): InteractionReaction {
	// The live document still holds this interaction's inputs unless a later
	// document replaced it; then the snapshot taken at close is the evidence.
	const liveHasThisInteraction = liveActivity.inputs.some(
		(entry) => entry.mark === window.record.id,
	);
	const activity =
		window.activityAtClose !== null && !liveHasThisInteraction
			? window.activityAtClose
			: liveActivity;
	return computeInteractionReaction({
		interactionId: window.record.id,
		startedAt: window.startedAt,
		windowEnd: window.closedAt ?? now,
		quietMs,
		page: activity,
		requests: driver.requests,
		navigations: driver.navigations,
	});
}

function waitForActivityOrTimeout(driver: PageDriver, timeoutMs: number): Promise<void> {
	return new Promise((resolve) => {
		const wake = (): void => {
			clearTimeout(timer);
			driver.activityWaiters.delete(wake);
			resolve();
		};
		const timer = setTimeout(wake, Math.max(0, timeoutMs));
		driver.activityWaiters.add(wake);
	});
}

/**
 * Waits (bounded) until the page settles after the interaction, then records
 * and returns its reaction. A window closed by a later interaction is judged
 * as it stands. The only timer is the quiet period itself: each wait ends at
 * the earliest moment the page could count as settled, or sooner on new
 * request or navigation activity.
 */
export async function settleInteraction(
	receipt: InteractionReceipt,
	options: { quietMs: number; timeoutMs: number },
): Promise<InteractionReaction> {
	const { driver, window } = getInteractionWindow(receipt, 'expect.interaction');
	return settleWindow(driver, window, options);
}

/**
 * Lets the page finish reacting to the box's last interaction, so evidence
 * that the browser reports late (an event stream opening) is in the record.
 */
export async function settleLatestInteraction(
	driver: PageDriver,
	options: { quietMs: number; timeoutMs: number },
): Promise<void> {
	const latest = driver.windows.at(-1);
	if (latest === undefined || latest.record.reaction !== undefined) {
		return;
	}
	await settleWindow(driver, latest, options);
}

async function settleWindow(
	driver: PageDriver,
	window: InteractionWindow,
	options: { quietMs: number; timeoutMs: number },
): Promise<InteractionReaction> {
	const { quietMs, timeoutMs } = options;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const activity = await readPageActivity(driver, window.markedAt ?? window.startedAt);
		const now = Date.now();
		const reaction = reactionFor(driver, window, activity, quietMs, now);
		if (reaction.settledMs !== null || window.closedAt !== null || now >= deadline) {
			driver.recordReaction(window, reaction);
			return reaction;
		}
		const lastActivityAt = Math.max(
			window.startedAt,
			...activity.mutations,
			...driver.requests.flatMap((request) => [request.startedAt, request.endedAt ?? 0]),
		);
		const hasPendingRequest = driver.requests.some(
			(request) => request.endedAt === null && !isLongLivedResourceType(request.resourceType),
		);
		// A pending request can only end with request activity, which wakes the wait.
		const wakeAt = hasPendingRequest ? deadline : Math.max(lastActivityAt + quietMs, now + 10);
		await waitForActivityOrTimeout(driver, Math.min(deadline, wakeAt) - now + 1);
	}
}

/** Every interaction still without a reaction gets one, judged on what was recorded. */
async function recordPendingReactions(driver: PageDriver): Promise<void> {
	const pending = driver.windows.filter((window) => window.record.reaction === undefined);
	if (pending.length === 0) {
		return;
	}
	const since = Math.min(...pending.map((window) => window.markedAt ?? window.startedAt));
	const activity = await readPageActivity(driver, since);
	const now = Date.now();
	for (const window of pending) {
		driver.recordReaction(
			window,
			reactionFor(driver, window, activity, DEFAULT_SETTLE_QUIET_MS, now),
		);
	}
}

/** ARIA roles `page.controls()` returns when no role is given. */
const INTERACTIVE_ROLES: readonly string[] = [
	'button',
	'link',
	'checkbox',
	'radio',
	'switch',
	'tab',
	'menuitem',
	'menuitemcheckbox',
	'menuitemradio',
	'option',
	'combobox',
	'textbox',
	'searchbox',
	'slider',
	'spinbutton',
	'treeitem',
];

export function missingBrowserCapabilityError(context: string): Error {
	return new Error(
		`${context} needs a browser automation capability, but none was injected. ` +
			`Pass \`browser\` to runBoxes(...) — the witness CLI wires its own CDP adapter ` +
			`automatically when an installed Chromium-family browser (Chrome, Edge, or ` +
			`Chromium) is found, or when WITNESS_BROWSER_PATH points at one.`,
	);
}

/** In-page global that accumulates tracked custom DOM events per event name. */
const TRACKED_EVENTS_GLOBAL = 'window.__witnessTrackedEvents';

/** Expression for how many tracked events of one name fired so far. */
export function trackedEventCountExpression(eventName: string): string {
	return `(((${TRACKED_EVENTS_GLOBAL} || {})[${JSON.stringify(eventName)}] || []).length)`;
}

/**
 * Expression for how many tracked events of one name carry the needle in
 * their JSON-serialized detail. Stored details are already JSON-safe, so the
 * in-page stringify cannot throw.
 */
export function trackedEventMatchCountExpression(eventName: string, needle: string): string {
	const occurrences = `((${TRACKED_EVENTS_GLOBAL} || {})[${JSON.stringify(eventName)}] || [])`;
	return `(${occurrences}.filter((occurrence) => JSON.stringify(occurrence.detail === undefined ? null : occurrence.detail).includes(${JSON.stringify(needle)})).length)`;
}

/** True when this tracked occurrence's serialized detail contains the needle. */
export function trackedEventMatchesDetail(event: TrackedPageEvent, needle: string): boolean {
	return JSON.stringify(event.detail ?? null).includes(needle);
}

/**
 * Installs an in-page listener that records every occurrence of the event
 * with a page-side timestamp and a JSON-safe copy of `event.detail`.
 * Capture-phase listeners on both window and document catch window-, document-
 * and element-dispatched events; the WeakSet dedupes propagation overlap.
 */
function trackEventScript(eventName: string): string {
	return `(() => {
	const name = ${JSON.stringify(eventName)};
	const store = (${TRACKED_EVENTS_GLOBAL} = ${TRACKED_EVENTS_GLOBAL} || Object.create(null));
	if (store[name]) { return; }
	store[name] = [];
	const seen = new WeakSet();
	// Framework event details routinely carry DOM nodes and circular
	// references (qwik's qsymbol carries the target element); a plain
	// JSON round trip would throw and degrade the whole detail to
	// '[object Object]'. Replace those values with readable placeholders so
	// the rest of the detail survives as structured receipt evidence.
	const safeDetail = (value) => {
		const visited = new WeakSet();
		const replacer = (key, candidate) => {
			if (typeof candidate === 'function') { return '[function]'; }
			if (typeof candidate === 'bigint') { return String(candidate); }
			if (typeof candidate === 'object' && candidate !== null) {
				if (candidate.nodeType === 1 && typeof candidate.tagName === 'string') {
					return '[element ' + candidate.tagName.toLowerCase() + ']';
				}
				if (typeof candidate.nodeType === 'number' && typeof candidate.nodeName === 'string') {
					return '[node ' + candidate.nodeName.toLowerCase() + ']';
				}
				if (visited.has(candidate)) { return '[circular]'; }
				visited.add(candidate);
			}
			return candidate;
		};
		try {
			return JSON.parse(JSON.stringify(value === undefined ? null : value, replacer));
		} catch {
			return String(value);
		}
	};
	const record = (event) => {
		if (seen.has(event)) { return; }
		seen.add(event);
		store[name].push({ at: new Date().toISOString(), detail: safeDetail(event.detail) });
	};
	window.addEventListener(name, record, true);
	document.addEventListener(name, record, true);
})()`;
}

/**
 * Pulls the latest tracked-event occurrences out of the live page into the
 * receipt record. A navigated (reloaded) page has a fresh document with no
 * tracked data; previously pulled evidence is kept in that case.
 */
export async function syncTrackedEvents(
	page: WitnessBrowserPage,
	record: PageRecord,
): Promise<void> {
	const trackedNames = Object.keys(record.trackedEvents);
	if (trackedNames.length === 0) {
		return;
	}
	let observed: unknown;
	try {
		observed = await page.evaluate(`(${TRACKED_EVENTS_GLOBAL} || {})`);
	} catch {
		// The page is already closing or mid-navigation; keep what we have.
		return;
	}
	if (observed === null || typeof observed !== 'object') {
		return;
	}
	for (const name of trackedNames) {
		const events = (observed as Record<string, unknown>)[name];
		if (Array.isArray(events)) {
			record.trackedEvents[name] = events as TrackedPageEvent[];
		}
	}
}

function snapshotSlug(label: string): string {
	const slug = label
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/g, '-')
		.replaceAll(/^-|-$/g, '');
	return slug.length === 0 ? 'snapshot' : slug;
}

/**
 * Per-box browser runtime: lazily launches one session through the injected
 * capability, attaches console/network evidence listeners to every page, and
 * writes screenshots + DOM/HTML snapshots under the receipt run directory.
 */
export function createBrowserEvidence(options: {
	browser: WitnessBrowser | undefined;
	headless: boolean;
	fileSystem: WitnessFileSystem;
	/** Absolute receipt run directory; snapshots are referenced relative to it. */
	runDir: string;
	/** Run-dir-relative directory for this box's page assets, e.g. 'box-1'. */
	assetDir: string;
	/** Default bounded wait for page interactions such as click(). */
	interactionTimeoutMs: number;
	onTimeline(type: string, detail: Record<string, unknown>): void;
}): BrowserEvidenceRuntime {
	const { browser, headless, fileSystem, runDir, assetDir, interactionTimeoutMs, onTimeline } =
		options;
	const pages: PageRecord[] = [];
	const openDrivers: PageDriver[] = [];
	let session: WitnessBrowserSession | null = null;
	let assetDirCreated = false;

	const ensureSession = async (): Promise<WitnessBrowserSession> => {
		if (session === null) {
			if (browser === undefined) {
				throw missingBrowserCapabilityError('browser.visit()');
			}
			session = await browser.launch({ headless });
			onTimeline('browser session started', { browser: browser.name, headless });
		}
		return session;
	};

	const snapshotPage = async (driver: PageDriver, label: string): Promise<void> => {
		if (!assetDirCreated) {
			await fileSystem.mkdir(path.join(runDir, assetDir), { recursive: true });
			assetDirCreated = true;
		}
		const baseName = `${driver.record.id}-${snapshotSlug(label)}-${driver.record.snapshots.length + 1}`;
		const htmlRelative = path.join(assetDir, `${baseName}.html`);
		const screenshotRelative = path.join(assetDir, `${baseName}.png`);

		const html = await driver.page.content();
		await fileSystem.writeTextFile(path.join(runDir, htmlRelative), html);
		onTimeline('dom snapshot captured', {
			page: driver.record.id,
			label,
			path: htmlRelative,
		});

		let screenshot: string | null = screenshotRelative;
		try {
			await driver.page.screenshot(path.join(runDir, screenshotRelative));
			onTimeline('screenshot captured', {
				page: driver.record.id,
				label,
				path: screenshotRelative,
			});
		} catch (error) {
			screenshot = null;
			onTimeline('screenshot failed', {
				page: driver.record.id,
				label,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		driver.record.snapshots.push({ label, screenshot, html: htmlRelative });
	};

	const visit = async (args: VisitArgs): Promise<PageHandle> => {
		const { baseUrl, route, environment, surface } = args;
		if (browser === undefined) {
			throw missingBrowserCapabilityError(`browser.visit('${route}')`);
		}
		const activeSession = await ensureSession();
		const url = new URL(route, baseUrl).href;
		const record: PageRecord = {
			id: `page-${pages.length + 1}`,
			route,
			environment,
			surface,
			url,
			consoleMessages: [],
			pageErrors: [],
			failedRequests: [],
			networkRequests: [],
			snapshots: [],
			navigations: [],
			trackedEvents: {},
			interactions: [],
			connections: [],
		};
		pages.push(record);

		const page = await activeSession.newPage();
		const driver: PageDriver = {
			page,
			record,
			requests: [],
			navigations: [],
			windows: [],
			activityWaiters: new Set(),
			recordReaction: (window, reaction) => {
				window.record.reaction = reaction;
				onTimeline('interaction reaction recorded', {
					page: record.id,
					interaction: window.record.id,
					kind: window.record.kind,
					documentReplaced: reaction.documentReplaced,
					requests: reaction.requests.length,
					duplicateRequests: reaction.duplicateRequests.length,
					layoutShift: reaction.layoutShift,
					nextPaintMs: reaction.nextPaintMs,
					settledMs: reaction.settledMs,
					longTasks: reaction.longTasks.length,
				});
			},
		};
		openDrivers.push(driver);
		const wakeActivityWaiters = (): void => {
			for (const wake of driver.activityWaiters) {
				wake();
			}
		};
		const openConnections = new Map<string, PageConnection>();
		const closeConnection = (requestId: string, at: string): void => {
			const connection = openConnections.get(requestId);
			if (connection !== undefined) {
				connection.closedAt = at;
				openConnections.delete(requestId);
			}
		};
		// Listeners attach before navigation so evidence from the very first
		// document request is captured.
		page.onConsoleMessage((message) => {
			record.consoleMessages.push(message);
			if (message.level === 'error') {
				onTimeline('console error captured', { page: record.id, text: message.text });
			}
		});
		page.onPageError((error) => {
			record.pageErrors.push(error);
			onTimeline('console error captured', {
				page: record.id,
				text: error.message,
				source: 'pageerror',
			});
		});
		page.onRequestFailed((request) => {
			record.failedRequests.push(request);
			onTimeline('network failure captured', {
				page: record.id,
				url: request.url,
				method: request.method,
				reason: request.reason,
			});
		});
		page.onNetworkRequest((request) => {
			record.networkRequests.push(request);
			onTimeline('network request completed', {
				page: record.id,
				url: request.url,
				method: request.method,
				resourceType: request.resourceType,
				startTimeMs: request.startTimeMs,
				responseTimeMs: request.responseTimeMs,
				endTimeMs: request.endTimeMs,
				durationMs: request.durationMs,
				status: request.status,
				failedReason: request.failedReason,
			});
		});
		page.onRequestActivity((activity) => {
			const now = activity.at ?? Date.now();
			if (activity.phase === 'started') {
				const alreadyStarted = driver.requests.some(
					(request) =>
						request.requestId === activity.requestId && request.endedAt === null,
				);
				if (!alreadyStarted) {
					driver.requests.push({
						requestId: activity.requestId,
						url: activity.url,
						method: activity.method,
						resourceType: activity.resourceType,
						startedAt: now,
						endedAt: null,
					});
				}
				if (isLongLivedResourceType(activity.resourceType)) {
					const connection: PageConnection = {
						kind: activity.resourceType === 'WebSocket' ? 'websocket' : 'event-stream',
						url: activity.url,
						openedAt: new Date(now).toISOString(),
						closedAt: null,
						...(activity.protocol === 'vite-hmr' ? { viteHmr: true as const } : {}),
					};
					record.connections.push(connection);
					openConnections.set(activity.requestId, connection);
				}
			} else {
				for (const request of driver.requests) {
					if (request.requestId === activity.requestId && request.endedAt === null) {
						request.endedAt = now;
					}
				}
				closeConnection(activity.requestId, new Date(now).toISOString());
			}
			wakeActivityWaiters();
		});
		await page.addInitScript(pageActivityRecorderScript());
		if (args.options?.networkConditions !== undefined) {
			await page.emulateNetwork(args.options.networkConditions);
			onTimeline('network emulation applied', {
				page: record.id,
				latencyMs: args.options.networkConditions.latencyMs,
				downloadThroughputBytesPerSecond:
					args.options.networkConditions.downloadThroughputBytesPerSecond,
				uploadThroughputBytesPerSecond:
					args.options.networkConditions.uploadThroughputBytesPerSecond,
				connectionType: args.options.networkConditions.connectionType ?? null,
			});
		}

		onTimeline('route requested', { environment, path: route, surface, url });
		await page.goto(url);
		onTimeline('route visited', { environment, path: route, surface, url });
		// Attached after the initial load on purpose: `navigations` evidence
		// answers "did the page reload after the visit?", so the initial
		// navigation must not count.
		page.onNavigated((navigatedUrl, kind) => {
			const now = Date.now();
			const at = new Date(now).toISOString();
			record.navigations.push({ url: navigatedUrl, at, kind });
			driver.navigations.push({ url: navigatedUrl, kind, at: now });
			if (kind === 'document') {
				// A replaced document takes its event streams and sockets with it.
				for (const requestId of openConnections.keys()) {
					closeConnection(requestId, at);
				}
			}
			onTimeline('page navigated', { page: record.id, url: navigatedUrl, kind });
			wakeActivityWaiters();
		});
		await snapshotPage(driver, 'visit');

		/**
		 * Marks the page, runs one input verb, and opens its reaction window at
		 * the moment dispatch started (after the actionability probe), closing
		 * the previous interaction's window there.
		 */
		const recordInteraction = async (
			dispatch: () => Promise<InputDispatch>,
			describe: (at: string) => PageInteractionAction,
		): Promise<InteractionReceipt> => {
			const id = `${record.id}:interaction-${record.interactions.length + 1}`;
			const previous = driver.windows.at(-1);
			const previousIsOpen = previous !== undefined && previous.closedAt === null;
			const marked = (await page
				.evaluate(
					markInteractionExpression(
						id,
						previousIsOpen ? (previous.markedAt ?? previous.startedAt) : null,
					),
				)
				.catch(() => null)) as { previous: unknown; markedAt: unknown } | null;
			const { dispatchedAt } = await dispatch();
			if (previousIsOpen) {
				previous.closedAt = dispatchedAt;
				previous.activityAtClose =
					marked?.previous === null || marked === null
						? null
						: asPageActivitySnapshot(marked.previous);
			}
			const markedAt = marked?.markedAt;
			const interaction = {
				...describe(new Date(dispatchedAt).toISOString()),
				id,
			} as PageInteraction;
			record.interactions.push(interaction);
			const window: InteractionWindow = {
				record: interaction,
				startedAt: dispatchedAt,
				markedAt: typeof markedAt === 'number' ? markedAt : null,
				closedAt: null,
				activityAtClose: null,
			};
			driver.windows.push(window);
			const receipt: InteractionReceipt = {
				id,
				page: record.id,
				kind: interaction.kind,
				at: interaction.at,
			};
			interactionWindows.set(receipt, { driver, window });
			return receipt;
		};

		const handle: PageHandle = {
			route,
			environment,
			url,
			reload: async (): Promise<InteractionReceipt> => {
				const receipt = await recordInteraction(
					() => page.reload(),
					(at) => ({ kind: 'reload', at }),
				);
				onTimeline('page reloaded', { page: record.id, url });
				return receipt;
			},
			content: () => page.content(),
			controls: async (controlsOptions?: PageControlsOptions): Promise<PageControl[]> => {
				const requestedRoles = controlsOptions?.role;
				const roles =
					requestedRoles === undefined
						? INTERACTIVE_ROLES
						: typeof requestedRoles === 'string'
							? [requestedRoles]
							: requestedRoles;
				const controls = await page.controls(roles);
				onTimeline('page controls listed', {
					page: record.id,
					roles,
					count: controls.length,
					controls: controls.map((control) => ({
						role: control.role,
						name: control.name,
						selector: control.selector,
					})),
				});
				return controls;
			},
			networkRequests: async (): Promise<BrowserNetworkRequest[]> => [
				...record.networkRequests,
			],
			emulateNetwork: (conditions): Promise<void> => page.emulateNetwork(conditions),
			clearNetworkEmulation: (): Promise<void> => page.clearNetworkEmulation(),
			click: async (
				selector: string,
				clickOptions?: { timeoutMs?: number },
			): Promise<InteractionReceipt> => {
				const timeoutMs = clickOptions?.timeoutMs ?? interactionTimeoutMs;
				const receipt = await recordInteraction(
					() => page.click(selector, timeoutMs),
					(at) => ({ kind: 'click', selector, at }),
				);
				onTimeline('page click', { page: record.id, selector });
				return receipt;
			},
			type: async (
				selector: string,
				text: string,
				typeOptions?: {
					clear?: boolean;
					keyEvents?: boolean;
					redact?: boolean;
					timeoutMs?: number;
				},
			): Promise<InteractionReceipt> => {
				const timeoutMs = typeOptions?.timeoutMs ?? interactionTimeoutMs;
				let passwordField = false;
				let redacted = true;
				const receipt = await recordInteraction(
					async () => {
						const typed = await page.type(
							selector,
							text,
							{
								clear: typeOptions?.clear ?? false,
								keyEvents: typeOptions?.keyEvents ?? true,
							},
							timeoutMs,
						);
						passwordField = typed.passwordField;
						// Redaction is the default; password fields are redacted even when
						// the box opts out — receipts are committed and read by agents.
						redacted = passwordField || (typeOptions?.redact ?? true);
						return typed;
					},
					(at) =>
						redacted
							? {
									kind: 'type',
									selector,
									at,
									textLength: text.length,
									redacted: true,
								}
							: {
									kind: 'type',
									selector,
									at,
									textLength: text.length,
									redacted: false,
									text: text.slice(0, RECORDED_TEXT_CAP),
									...(text.length > RECORDED_TEXT_CAP ? { truncated: true } : {}),
								},
				);
				onTimeline('page type', {
					page: record.id,
					selector,
					textLength: text.length,
					redacted,
					...(passwordField ? { reason: 'password-field' } : {}),
				});
				return receipt;
			},
			hover: async (
				selector: string,
				hoverOptions?: { modifiers?: KeyModifier[]; timeoutMs?: number },
			): Promise<InteractionReceipt> => {
				const timeoutMs = hoverOptions?.timeoutMs ?? interactionTimeoutMs;
				const receipt = await recordInteraction(
					() => page.hover(selector, keyModifierMask(hoverOptions?.modifiers), timeoutMs),
					(at) => ({ kind: 'hover', selector, at }),
				);
				onTimeline('page hover', { page: record.id, selector });
				return receipt;
			},
			press: async (
				selector: string,
				key: string,
				pressOptions?: { modifiers?: KeyModifier[]; timeoutMs?: number },
			): Promise<InteractionReceipt> => {
				const timeoutMs = pressOptions?.timeoutMs ?? interactionTimeoutMs;
				const modifiers = pressOptions?.modifiers ?? [];
				const receipt = await recordInteraction(
					() => page.press(selector, key, keyModifierMask(modifiers), timeoutMs),
					(at) => ({ kind: 'press', selector, key, modifiers, at }),
				);
				onTimeline('page press', { page: record.id, selector, key, modifiers });
				return receipt;
			},
			drag: async (
				from: string,
				to: string | { x: number; y: number },
				dragOptions?: { steps?: number; timeoutMs?: number },
			): Promise<InteractionReceipt> => {
				const timeoutMs = dragOptions?.timeoutMs ?? interactionTimeoutMs;
				const receipt = await recordInteraction(
					() => page.drag(from, to, dragOptions?.steps ?? 4, timeoutMs),
					(at) => ({ kind: 'drag', selector: from, to, at }),
				);
				onTimeline('page drag', { page: record.id, selector: from, to });
				return receipt;
			},
			scroll: async (
				target: string | null,
				delta: { x?: number; y?: number },
				scrollOptions?: { gesture?: boolean; timeoutMs?: number },
			): Promise<InteractionReceipt> => {
				const timeoutMs = scrollOptions?.timeoutMs ?? interactionTimeoutMs;
				const deltaX = delta.x ?? 0;
				const deltaY = delta.y ?? 0;
				const receipt = await recordInteraction(
					() =>
						page.scroll(
							target,
							deltaX,
							deltaY,
							scrollOptions?.gesture ?? false,
							timeoutMs,
						),
					(at) => ({
						kind: 'scroll',
						deltaX,
						deltaY,
						at,
						...(target === null ? {} : { selector: target }),
					}),
				);
				onTimeline('page scroll', {
					page: record.id,
					target: target ?? 'page',
					deltaX,
					deltaY,
				});
				return receipt;
			},
			trackEvents: async (...eventNames: string[]): Promise<void> => {
				for (const eventName of eventNames) {
					await page.evaluate(trackEventScript(eventName));
					record.trackedEvents[eventName] ??= [];
					onTimeline('page event tracking started', {
						page: record.id,
						event: eventName,
					});
				}
			},
		};
		pageDrivers.set(handle, driver);
		return handle;
	};

	const captureOpenPages = async (label: string): Promise<void> => {
		for (const driver of openDrivers) {
			await snapshotPage(driver, label);
		}
	};

	const closeAll = async (): Promise<void> => {
		for (const driver of openDrivers.splice(0)) {
			// Late tracked events (after the last assertion) still become evidence.
			await syncTrackedEvents(driver.page, driver.record);
			await recordPendingReactions(driver);
			await driver.page.close().catch(() => undefined);
		}
		if (session !== null) {
			await session.close().catch(() => undefined);
			session = null;
			onTimeline('browser session closed', {});
		}
	};

	return { pages, visit, captureOpenPages, closeAll };
}
