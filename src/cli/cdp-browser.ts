/**
 * Adapts raw CDP connections into the `WitnessBrowserSession` /
 * `WitnessBrowserPage` capability surface. Everything here speaks plain CDP
 * JSON over the injected connection — process launch and filesystem writes
 * stay behind the `LaunchedBrowserEndpoint` the host boundary
 * (`browser-launch.ts`) provides, so this module is runtime-agnostic.
 */
import type {
	BrowserNetworkRequest,
	BrowserRequestActivity,
	PageControl,
	WitnessBrowserPage,
	WitnessBrowserSession,
} from '../browser.ts';
import { PageUnansweredError } from '../browser.ts';
import { createCdpConnection, openCdpSocket } from './cdp-client.ts';
import type { CdpConnection, CdpSocket } from './cdp-client.ts';

/** A launched browser process, reachable over its DevTools endpoint. */
export type LaunchedBrowserEndpoint = {
	webSocketDebuggerUrl: string;
	/** Host write for screenshot bytes (the one binary write witness does). */
	writeBinaryFile(filePath: string, bytes: Uint8Array): Promise<void>;
	/** Kills the browser process (best effort) and removes its temp profile. */
	shutdown(): Promise<void>;
	/** Resolves when the browser process exits, however it dies. */
	exited?: Promise<void>;
};

/** Upper bound for a navigation to reach its load event. */
const NAVIGATION_TIMEOUT_MS = 30_000;
/** Coarse in-page re-check timer for frames where rAF is throttled or absent. */
const WAIT_SAFETY_TICK_MS = 100;
/** Host-side slack above the in-page deadline before declaring the page hung. */
const HOST_BACKSTOP_SLACK_MS = 500;
/** Pause before re-evaluating after a navigation destroys the wait's context. */
const CONTEXT_RETRY_PAUSE_MS = 20;
/** Bound on a plain page read; a live page answers one in milliseconds. */
export const PAGE_ANSWER_TIMEOUT_MS = 10_000;
/** Bound on a screenshot capture producing its frame. */
export const SCREENSHOT_TIMEOUT_MS = 10_000;
/** Most initiator frames a request record keeps. */
const INITIATOR_FRAME_LIMIT = 12;

/** CDP Runtime.RemoteObject, reduced to the fields witness reads. */
export type CdpRemoteObject = {
	type?: string;
	subtype?: string;
	value?: unknown;
	unserializableValue?: string;
	description?: string;
};

type CdpExceptionDetails = {
	text?: string;
	exception?: CdpRemoteObject;
};

type NetworkRequestRecord = {
	url: string;
	method: string;
	resourceType: string | null;
	startTimeMs: number;
	responseTimeMs: number | null;
	endTimeMs: number | null;
	status: number | null;
	mimeType: string | null;
	encodedDataLength: number | null;
	failedReason: string | null;
	initiatorType: string | null;
	initiatorStack: string[] | null;
};

/** CDP Runtime.StackTrace, reduced to the fields witness reads. */
export type CdpStackTrace = {
	description?: string;
	callFrames?: Array<{
		functionName?: string;
		url?: string;
		lineNumber?: number;
		columnNumber?: number;
	}>;
	parent?: CdpStackTrace;
};

/**
 * The script frames that started a request, async parents included, as
 * `name url:line:column` lines (1-based), so a receipt names the code behind
 * each fetch. Async boundaries appear as `-- description --` lines.
 */
export function initiatorFrames(stack: CdpStackTrace | undefined): string[] | null {
	const frames: string[] = [];
	for (
		let link = stack;
		link !== undefined && frames.length < INITIATOR_FRAME_LIMIT;
		link = link.parent
	) {
		if (link.description !== undefined && link.description !== '') {
			frames.push(`-- ${link.description} --`);
		}
		for (const frame of link.callFrames ?? []) {
			frames.push(
				`${frame.functionName || '(anonymous)'} ${frame.url ?? ''}:${(frame.lineNumber ?? 0) + 1}:${(frame.columnNumber ?? 0) + 1}`,
			);
		}
	}
	return frames.length === 0 ? null : frames.slice(0, INITIATOR_FRAME_LIMIT);
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The value an in-page wait resolves when its deadline passes. Resolving a
 * sentinel (instead of rejecting) keeps the timeout path distinguishable from
 * a real page-side failure such as a destroyed execution context.
 */
export const WAIT_TIMED_OUT_SENTINEL = '__witness_wait_timed_out__';

/**
 * Wraps a caller predicate in an in-page wait: one expression whose promise
 * resolves the predicate's value once it turns truthy, or the timeout
 * sentinel when the embedded deadline passes. Re-checks on every animation
 * frame plus a coarse safety tick, because headless Chrome can throttle or
 * suspend rAF on non-visible frames. Everything lives inside the IIFE so the
 * wait never clobbers page globals (trackEvents state in particular).
 */
export function buildInPageWaitExpression(predicateExpression: string, timeoutMs: number): string {
	return `(() => {
	const deadline = Date.now() + ${Math.ceil(timeoutMs)};
	const evaluatePredicate = () => {
		try {
			return (${predicateExpression});
		} catch {
			// A throwing predicate (mid-mutation DOM read) is not-ready, not fatal.
			return null;
		}
	};
	return new Promise((resolve) => {
		let settled = false;
		const settle = (value) => {
			if (settled) { return; }
			settled = true;
			resolve(value);
		};
		const scheduleNextCheck = () => {
			let checkedThisRound = false;
			const runOnce = () => {
				if (checkedThisRound || settled) { return; }
				checkedThisRound = true;
				check();
			};
			if (typeof requestAnimationFrame === 'function') { requestAnimationFrame(runOnce); }
			setTimeout(runOnce, ${WAIT_SAFETY_TICK_MS});
		};
		const check = () => {
			if (settled) { return; }
			const value = evaluatePredicate();
			if (value) { settle(value); return; }
			if (Date.now() >= deadline) { settle(${JSON.stringify(WAIT_TIMED_OUT_SENTINEL)}); return; }
			scheduleNextCheck();
		};
		check();
	});
})()`;
}

/** Resolved instead of the page's answer when the host backstop fires first. */
const HOST_BACKSTOP_TIMED_OUT = Symbol('witness host backstop timed out');

async function raceHostBackstop(
	pageAnswer: Promise<unknown>,
	backstopMs: number,
): Promise<unknown> {
	let backstopTimer: ReturnType<typeof setTimeout> | undefined;
	const backstop = new Promise<typeof HOST_BACKSTOP_TIMED_OUT>((resolve) => {
		backstopTimer = setTimeout(() => resolve(HOST_BACKSTOP_TIMED_OUT), backstopMs);
	});
	try {
		// Promise.race subscribes to both, so a late page rejection after the
		// backstop fires is still absorbed instead of becoming unhandled.
		return await Promise.race([pageAnswer, backstop]);
	} finally {
		clearTimeout(backstopTimer);
	}
}

/** Signals that the wait's execution context died before the page answered. */
const EXECUTION_CONTEXT_GONE = Symbol('witness execution context gone');

export type InPageWaitOptions = {
	/** Page-side predicate; its first truthy value resolves the wait. */
	predicateExpression: string;
	timeoutMs: number;
	/** Error message used for both the in-page and host-side timeout paths. */
	describeTimeout(): string;
	/** Runtime.evaluate (awaitPromise) boundary, injected so it is testable. */
	evaluateExpression(expression: string): Promise<unknown>;
	/**
	 * Subscribes to the page's context-destroyed events; returns unsubscribe.
	 * Needed because Chrome never answers an awaitPromise evaluate whose
	 * context died — the in-flight wait must be abandoned on this signal.
	 */
	onExecutionContextGone?(listener: () => void): () => void;
	hostBackstopSlackMs?: number;
	contextRetryPauseMs?: number;
};

/**
 * Bounded, event-driven wait on an in-page predicate: a single
 * Runtime.evaluate awaits the predicate inside the page instead of the host
 * polling round-trips.
 *
 * Two non-obvious constraints hold here:
 * - Navigation semantic: a navigation destroys the in-page promise with its
 *   execution context (the evaluate call hangs or rejects). The wait retries
 *   against the new document with the remaining time budget, preserving the
 *   navigation-tolerant behavior of the previous host-side poll.
 * - Host backstop: the in-page deadline is authoritative, but a hung or
 *   silently-discarded page must not hang the host, so each evaluate is raced
 *   against a host timer slightly above the remaining budget.
 */
export async function waitForInPagePredicate(options: InPageWaitOptions): Promise<unknown> {
	const {
		predicateExpression,
		timeoutMs,
		describeTimeout,
		evaluateExpression,
		onExecutionContextGone,
		hostBackstopSlackMs = HOST_BACKSTOP_SLACK_MS,
		contextRetryPauseMs = CONTEXT_RETRY_PAUSE_MS,
	} = options;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			throw new Error(describeTimeout());
		}
		let unsubscribeContextGone: (() => void) | undefined;
		let outcome: unknown;
		try {
			// Subscribe before evaluating so a navigation racing the evaluate
			// command is never missed.
			const contextGone = new Promise<typeof EXECUTION_CONTEXT_GONE>((resolve) => {
				unsubscribeContextGone = onExecutionContextGone?.(() =>
					resolve(EXECUTION_CONTEXT_GONE),
				);
			});
			const pageAnswer = Promise.race([
				evaluateExpression(buildInPageWaitExpression(predicateExpression, remainingMs)),
				contextGone,
			]);
			outcome = await raceHostBackstop(pageAnswer, remainingMs + hostBackstopSlackMs);
		} catch (error) {
			if (error instanceof PageUnansweredError) {
				throw error;
			}
			// A rejected evaluate means the context died mid-wait too.
			outcome = EXECUTION_CONTEXT_GONE;
		} finally {
			unsubscribeContextGone?.();
		}
		if (outcome === EXECUTION_CONTEXT_GONE) {
			// The pause keeps the retry from spinning the CDP channel while
			// the new document attaches; the deadline above bounds the loop.
			await delay(contextRetryPauseMs);
			continue;
		}
		if (outcome === WAIT_TIMED_OUT_SENTINEL || outcome === HOST_BACKSTOP_TIMED_OUT) {
			throw new Error(describeTimeout());
		}
		return outcome;
	}
}

/**
 * One console argument as receipt text: primitives print their raw value so
 * recorded console messages stay substring-assertable (boxes and tests match
 * fragments of the text), everything else falls back to the remote object
 * description.
 */
export function consoleArgumentText(argument: CdpRemoteObject): string {
	if (argument.unserializableValue !== undefined) {
		return argument.unserializableValue;
	}
	// CDP frames arrive as parsed JSON, so a present value is JSON-safe.
	if (argument.value !== undefined) {
		if (typeof argument.value === 'string') {
			return argument.value;
		}
		return JSON.stringify(argument.value);
	}
	return argument.description ?? argument.type ?? '';
}

/** First line of the page-side exception, mirroring a thrown Error's message. */
function pageExceptionMessage(details: CdpExceptionDetails): string {
	const exception = details.exception;
	const description =
		exception?.description ??
		(exception?.value !== undefined
			? String(exception.value)
			: (details.text ?? 'Unhandled page exception'));
	return description.split('\n')[0]!;
}

/** Bare `outerHTML` drops the doctype; serialize and re-attach it. */
const PAGE_CONTENT_EXPRESSION = `(() => {
	const doctype = document.doctype === null
		? null
		: new XMLSerializer().serializeToString(document.doctype);
	const root = document.documentElement;
	return { doctype, html: root === null ? '' : root.outerHTML };
})()`;

export function composePageContent(parts: { doctype: string | null; html: string }): string {
	if (parts.doctype === null || parts.doctype === '') {
		return parts.html;
	}
	return `${parts.doctype}\n${parts.html}`;
}

/**
 * Actionability probe + click point in one page-side pass: the element must
 * exist, be rendered (non-empty rect, not display:none/visibility:hidden) and
 * not be disabled. Scrolls it into view instantly (a smooth scroll would still
 * be moving when the point is read), then requires a finite center inside the
 * viewport that hit-tests to the element itself or a descendant, so an overlay
 * covering it keeps the probe waiting instead of clicking the overlay.
 */
export function clickPointExpression(selector: string): string {
	return `(() => {
	const element = document.querySelector(${JSON.stringify(selector)});
	if (element === null) { return null; }
	if (element.disabled === true) { return null; }
	const style = getComputedStyle(element);
	if (style.display === 'none' || style.visibility === 'hidden') { return null; }
	element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
	const rect = element.getBoundingClientRect();
	if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite)
		|| rect.width <= 0 || rect.height <= 0) { return null; }
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;
	if (!Number.isFinite(x) || !Number.isFinite(y)
		|| x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) { return null; }
	const receiver = document.elementFromPoint(x, y);
	if (receiver === null || !element.contains(receiver)) { return null; }
	return { x, y };
})()`;
}

/**
 * Focus-shaped actionability probe for key-directed verbs: same visibility
 * rules as the click probe, then focuses the element in-page (deterministic,
 * no overlay-interception risk, no spurious click in the evidence). `type`
 * additionally rejects readonly fields and may clear the value; the returned
 * `password` flag lets evidence recording force redaction.
 */
function focusTargetExpression(
	selector: string,
	options: { rejectReadonly: boolean; clear: boolean },
): string {
	return `(() => {
	const element = document.querySelector(${JSON.stringify(selector)});
	if (element === null) { return null; }
	if (element.disabled === true) { return null; }
	${options.rejectReadonly ? 'if (element.readOnly === true) { return null; }' : ''}
	const style = getComputedStyle(element);
	if (style.display === 'none' || style.visibility === 'hidden') { return null; }
	element.scrollIntoView({ block: 'center', inline: 'center' });
	const rect = element.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) { return null; }
	element.focus();
	${
		options.clear
			? `if ('value' in element && element.value !== '') {
		element.value = '';
		element.dispatchEvent(new Event('input', { bubbles: true }));
	}`
			: ''
	}
	return { focused: true, password: element.type === 'password' };
})()`;
}

/**
 * Scroll probe: resolves the dispatch point (element center, or viewport
 * center for a null selector) plus the current scroll position of the target,
 * so the driver can confirm — event-driven, never a sleep — that the wheel
 * frame actually moved something.
 */
function scrollPointExpression(selector: string | null): string {
	if (selector === null) {
		return `(() => ({
	x: Math.floor(innerWidth / 2),
	y: Math.floor(innerHeight / 2),
	before: scrollY,
}))()`;
	}
	return `(() => {
	const element = document.querySelector(${JSON.stringify(selector)});
	if (element === null) { return null; }
	const style = getComputedStyle(element);
	if (style.display === 'none' || style.visibility === 'hidden') { return null; }
	element.scrollIntoView({ block: 'center', inline: 'center' });
	const rect = element.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) { return null; }
	return {
		x: rect.left + rect.width / 2,
		y: rect.top + rect.height / 2,
		before: element.scrollTop + element.scrollLeft,
	};
})()`;
}

function scrollChangedExpression(selector: string | null, before: number): string {
	if (selector === null) {
		return `scrollY !== ${before}`;
	}
	return `(() => {
	const element = document.querySelector(${JSON.stringify(selector)});
	if (element === null) { return false; }
	return element.scrollTop + element.scrollLeft !== ${before};
})()`;
}

type NamedKey = { key: string; code: string; windowsVirtualKeyCode: number };

/**
 * Deliberately small key table: the named keys interaction verbs actually
 * need, plus a printable-character fallback. Not a keyboard-layout model.
 */
const NAMED_KEYS: Record<string, NamedKey> = {
	Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
	Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
	Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
	Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
	Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
	ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
	ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
	ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
	ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
	Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
	End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
	PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
	PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
	Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
};

/** Modifier keys dispatched around a chord, in a fixed press order. */
const MODIFIER_KEYS: ReadonlyArray<{ bit: number } & NamedKey> = [
	{ bit: 1, key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 },
	{ bit: 2, key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
	{ bit: 4, key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91 },
	{ bit: 8, key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 },
];

function printableKeyCode(character: string): NamedKey {
	const upper = character.toUpperCase();
	const code = /^[a-z]$/i.test(character)
		? `Key${upper}`
		: /^[0-9]$/.test(character)
			? `Digit${character}`
			: '';
	return { key: character, code, windowsVirtualKeyCode: upper.charCodeAt(0) };
}

function resolveKey(name: string): { named: NamedKey; printable: boolean } {
	const named = NAMED_KEYS[name];
	if (named !== undefined) {
		return { named, printable: false };
	}
	if (name.length === 1) {
		return { named: printableKeyCode(name), printable: true };
	}
	throw new Error(
		`press: unknown key '${name}'. Supported named keys: ${Object.keys(NAMED_KEYS).join(', ')}; any single printable character also works.`,
	);
}

/** Accessibility.AXNode, reduced to the fields `controls()` reads. */
type AxNode = {
	ignored?: boolean;
	role?: { value?: unknown };
	name?: { value?: unknown };
	properties?: Array<{ name: string; value?: { value?: unknown } }>;
	backendDOMNodeId?: number;
};

const CONTROLS_OBJECT_GROUP = 'witness-controls';

/**
 * Runs with `this` bound to one element: the shortest selector that matches
 * only it — a unique id, or a child-index path from the nearest unique id.
 */
const UNIQUE_SELECTOR_FUNCTION = `function () {
	const isUnique = (selector) => document.querySelectorAll(selector).length === 1;
	const idSelector = (element) => element.id ? '#' + CSS.escape(element.id) : null;
	const ownId = idSelector(this);
	if (ownId !== null && isUnique(ownId)) { return ownId; }
	const steps = [];
	let element = this;
	while (element && element.nodeType === 1 && element !== document.documentElement) {
		const id = idSelector(element);
		if (id !== null && isUnique(id)) { steps.unshift(id); return steps.join(' > '); }
		const index = Array.from(element.parentElement ? element.parentElement.children : []).indexOf(element) + 1;
		steps.unshift(element.tagName.toLowerCase() + ':nth-child(' + index + ')');
		element = element.parentElement;
	}
	steps.unshift('html');
	return steps.join(' > ');
}`;

function decodeBase64(data: string): Uint8Array {
	const binary = atob(data);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

type CdpPageWiring = {
	/** The page's flattened session handle on the shared browser socket. */
	pageConnection: CdpConnection;
	/** Target.closeTarget only answers on the browser-level connection. */
	browserConnection: CdpConnection;
	targetId: string;
	writeBinaryFile(filePath: string, bytes: Uint8Array): Promise<void>;
	pageAnswerTimeoutMs: number;
	screenshotTimeoutMs: number;
};

/** Races `work` against a timer that rejects with `timeoutError()`. */
async function withinMs<T>(work: Promise<T>, ms: number, timeoutError: () => Error): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(timeoutError()), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function createCdpPage(wiring: CdpPageWiring): Promise<WitnessBrowserPage> {
	const { pageConnection, browserConnection, targetId, writeBinaryFile } = wiring;

	// The domain enables are independent commands; issue them together.
	// Inspector delivers targetCrashed.
	await Promise.all([
		pageConnection.send('Page.enable'),
		pageConnection.send('Runtime.enable'),
		pageConnection.send('Network.enable'),
		pageConnection.send('Inspector.enable'),
	]);

	// A crashed renderer never answers, so every call waiting on it would hang.
	let crashed: PageUnansweredError | null = null;
	const crashListeners = new Set<(error: PageUnansweredError) => void>();
	pageConnection.on('Inspector.targetCrashed', () => {
		crashed ??= new PageUnansweredError("the page's renderer process crashed");
		for (const listener of crashListeners) {
			listener(crashed);
		}
	});
	const answeredUnlessCrashed = <T>(call: Promise<T>): Promise<T> => {
		if (crashed !== null) {
			// The call may still settle later; absorb it.
			call.catch(() => undefined);
			return Promise.reject(crashed);
		}
		let onCrash: ((error: PageUnansweredError) => void) | undefined;
		const crash = new Promise<never>((_resolve, reject) => {
			onCrash = reject;
			crashListeners.add(onCrash);
		});
		return Promise.race([call, crash]).finally(() => crashListeners.delete(onCrash!));
	};
	const answeredWithin = <T>(call: Promise<T>, what: string): Promise<T> =>
		withinMs(
			answeredUnlessCrashed(call),
			wiring.pageAnswerTimeoutMs,
			() =>
				new PageUnansweredError(
					`the page did not answer ${what} within ${wiring.pageAnswerTimeoutMs}ms: its main thread is busy or its renderer hung`,
				),
		);
	// CDP defines a page target's main frame id as the target id itself, so
	// the Page.getFrameTree round-trip is unnecessary.
	const mainFrameId = targetId;

	// One CDP listener per event, fanned out to adapter listeners. Evidence
	// listeners register before goto(), and onNavigated registers after the
	// initial load on purpose (see browser.ts), so dispatching through these
	// arrays preserves that contract.
	const loadWaiters = new Set<() => void>();
	pageConnection.on('Page.loadEventFired', () => {
		const waiters = [...loadWaiters];
		loadWaiters.clear();
		for (const waiter of waiters) {
			waiter();
		}
	});

	// Navigation announces itself with these Runtime events. In-flight
	// in-page waits hang when their context dies (Chrome never answers the
	// evaluate), so each wait subscribes here to abandon and retry.
	const executionContextGoneListeners = new Set<() => void>();
	const notifyExecutionContextGone = (): void => {
		// Listeners only resolve promises here; their unsubscribe runs on a
		// later microtask, so iterating the live Set is safe.
		for (const listener of executionContextGoneListeners) {
			listener();
		}
	};
	pageConnection.on('Runtime.executionContextsCleared', notifyExecutionContextGone);
	pageConnection.on('Runtime.executionContextDestroyed', notifyExecutionContextGone);
	const subscribeExecutionContextGone = (listener: () => void): (() => void) => {
		executionContextGoneListeners.add(listener);
		return () => executionContextGoneListeners.delete(listener);
	};

	/** Resolves on the next load event; rejects after the navigation bound. */
	const nextLoadEvent = (action: string): { loaded: Promise<void>; cancel(): void } => {
		let cancel = (): void => undefined;
		const loaded = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				loadWaiters.delete(waiter);
				reject(
					new Error(
						`${action} did not reach the load event within ${NAVIGATION_TIMEOUT_MS}ms.`,
					),
				);
			}, NAVIGATION_TIMEOUT_MS);
			const waiter = (): void => {
				clearTimeout(timer);
				resolve();
			};
			loadWaiters.add(waiter);
			cancel = (): void => {
				clearTimeout(timer);
				loadWaiters.delete(waiter);
				resolve();
			};
		});
		return { loaded, cancel };
	};

	const evaluateExpression = async (expression: string): Promise<unknown> => {
		const evaluation = await answeredUnlessCrashed(
			pageConnection.send('Runtime.evaluate', {
				expression,
				returnByValue: true,
				awaitPromise: true,
			}),
		);
		const exceptionDetails = evaluation.exceptionDetails as CdpExceptionDetails | undefined;
		if (exceptionDetails !== undefined) {
			throw new Error(pageExceptionMessage(exceptionDetails));
		}
		return (evaluation.result as CdpRemoteObject | undefined)?.value;
	};

	const navigateAndAwaitLoad = async (
		action: string,
		navigate: () => Promise<Record<string, unknown>>,
	): Promise<void> => {
		// The waiter registers before the command so a load event racing the
		// command response is never missed.
		const load = nextLoadEvent(action);
		let outcome: Record<string, unknown>;
		try {
			outcome = await navigate();
		} catch (error) {
			load.cancel();
			throw error;
		}
		const errorText = outcome.errorText;
		if (typeof errorText === 'string' && errorText !== '') {
			load.cancel();
			throw new Error(`${action} failed: ${errorText}`);
		}
		await load.loaded;
	};

	const networkRequestListeners = new Set<(request: BrowserNetworkRequest) => void>();
	const emitNetworkRequest = (request: NetworkRequestRecord): void => {
		const completed: BrowserNetworkRequest = {
			...request,
			durationMs: request.endTimeMs === null ? null : request.endTimeMs - request.startTimeMs,
		};
		for (const listener of networkRequestListeners) {
			listener(completed);
		}
	};

	// requestId -> request facts, evicted once the request settles either way.
	const inflightRequests = new Map<string, NetworkRequestRecord>();
	pageConnection.on('Network.requestWillBeSent', (params) => {
		const requestId = params.requestId as string;
		const request = params.request as { url?: string; method?: string } | undefined;
		const initiator = params.initiator as { type?: string; stack?: CdpStackTrace } | undefined;
		inflightRequests.set(requestId, {
			url: request?.url ?? '',
			method: request?.method ?? 'GET',
			resourceType: (params.type as string | undefined) ?? null,
			startTimeMs: Number(params.timestamp ?? 0) * 1000,
			responseTimeMs: null,
			endTimeMs: null,
			status: null,
			mimeType: null,
			encodedDataLength: null,
			failedReason: null,
			initiatorType: initiator?.type ?? null,
			initiatorStack: initiatorFrames(initiator?.stack),
		});
	});
	pageConnection.on('Network.responseReceived', (params) => {
		const request = inflightRequests.get(params.requestId as string);
		if (request === undefined) {
			return;
		}
		const response = params.response as { status?: number; mimeType?: string } | undefined;
		request.responseTimeMs = Number(params.timestamp ?? 0) * 1000;
		request.status = typeof response?.status === 'number' ? response.status : null;
		request.mimeType = response?.mimeType ?? null;
		request.resourceType = (params.type as string | undefined) ?? request.resourceType;
	});
	pageConnection.on('Network.loadingFinished', (params) => {
		const requestId = params.requestId as string;
		const request = inflightRequests.get(requestId);
		if (request === undefined) {
			return;
		}
		inflightRequests.delete(requestId);
		request.endTimeMs = Number(params.timestamp ?? 0) * 1000;
		request.encodedDataLength =
			typeof params.encodedDataLength === 'number' ? params.encodedDataLength : null;
		emitNetworkRequest(request);
	});

	const uniqueSelectorForNode = async (backendNodeId: number): Promise<string | null> => {
		try {
			const resolved = await pageConnection.send('DOM.resolveNode', {
				backendNodeId,
				objectGroup: CONTROLS_OBJECT_GROUP,
			});
			const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId;
			if (objectId === undefined) {
				return null;
			}
			const result = await pageConnection.send('Runtime.callFunctionOn', {
				objectId,
				functionDeclaration: UNIQUE_SELECTOR_FUNCTION,
				returnByValue: true,
			});
			const value = (result.result as CdpRemoteObject | undefined)?.value;
			return typeof value === 'string' ? value : null;
		} catch {
			// The node left the DOM between the tree read and the resolve.
			return null;
		}
	};

	const requestActivityListeners = new Set<(activity: BrowserRequestActivity) => void>();
	const emitRequestActivity = (activity: BrowserRequestActivity): void => {
		for (const listener of requestActivityListeners) {
			listener(activity);
		}
	};
	// Network events carry a monotonic `timestamp`; the start events also carry
	// `wallTime`. Their difference converts every monotonic time to epoch ms.
	let wallClockOffsetMs: number | null = null;
	const epochMsOf = (params: Record<string, unknown>): number | undefined => {
		const timestamp = typeof params.timestamp === 'number' ? params.timestamp * 1000 : null;
		if (typeof params.wallTime === 'number' && timestamp !== null) {
			wallClockOffsetMs = params.wallTime * 1000 - timestamp;
		}
		if (timestamp === null || wallClockOffsetMs === null) {
			return undefined;
		}
		return timestamp + wallClockOffsetMs;
	};
	pageConnection.on('Network.requestWillBeSent', (params) => {
		const request = params.request as { url?: string; method?: string } | undefined;
		const at = epochMsOf(params);
		emitRequestActivity({
			phase: 'started',
			requestId: params.requestId as string,
			url: request?.url ?? '',
			method: request?.method ?? 'GET',
			resourceType: (params.type as string | undefined) ?? null,
			...(at === undefined ? {} : { at }),
		});
	});
	const emitRequestFinished = (params: Record<string, unknown>): void => {
		const at = epochMsOf(params);
		emitRequestActivity({
			phase: 'finished',
			requestId: params.requestId as string,
			url: '',
			method: '',
			resourceType: null,
			...(at === undefined ? {} : { at }),
		});
	};
	pageConnection.on('Network.loadingFinished', emitRequestFinished);
	pageConnection.on('Network.loadingFailed', emitRequestFinished);
	const webSocketUrls = new Map<string, string>();
	pageConnection.on('Network.webSocketCreated', (params) => {
		webSocketUrls.set(params.requestId as string, (params.url as string | undefined) ?? '');
	});
	pageConnection.on('Network.webSocketWillSendHandshakeRequest', (params) => {
		const requestId = params.requestId as string;
		const headers = (params.request as { headers?: Record<string, string> } | undefined)
			?.headers;
		const protocolHeader = Object.entries(headers ?? {}).find(
			([name]) => name.toLowerCase() === 'sec-websocket-protocol',
		);
		const at = epochMsOf(params);
		emitRequestActivity({
			phase: 'started',
			requestId,
			url: webSocketUrls.get(requestId) ?? '',
			method: 'GET',
			resourceType: 'WebSocket',
			...(protocolHeader === undefined ? {} : { protocol: protocolHeader[1] }),
			...(at === undefined ? {} : { at }),
		});
	});
	pageConnection.on('Network.webSocketClosed', (params) => {
		webSocketUrls.delete(params.requestId as string);
		emitRequestFinished(params);
	});

	return {
		goto: (url) =>
			navigateAndAwaitLoad(`goto ${url}`, () =>
				pageConnection.send('Page.navigate', { url }),
			),
		reload: async () => {
			const dispatchedAt = Date.now();
			await navigateAndAwaitLoad('reload', () => pageConnection.send('Page.reload'));
			return { dispatchedAt };
		},
		addInitScript: async (source) => {
			await pageConnection.send('Page.addScriptToEvaluateOnNewDocument', { source });
		},
		content: async () => {
			const parts = await answeredWithin(
				evaluateExpression(PAGE_CONTENT_EXPRESSION),
				'a content read',
			);
			return composePageContent(parts as { doctype: string | null; html: string });
		},
		screenshot: async (filePath) => {
			// A background tab produces no frame, so capture would wait forever.
			await answeredUnlessCrashed(pageConnection.send('Page.bringToFront'));
			// optimizeForSpeed picks the fast PNG codec; its partial-alpha quirk
			// is irrelevant for opaque pages, and the artifact stays a .png.
			const capture = await withinMs(
				answeredUnlessCrashed(
					pageConnection.send('Page.captureScreenshot', {
						format: 'png',
						optimizeForSpeed: true,
					}),
				),
				wiring.screenshotTimeoutMs,
				() =>
					new Error(
						`Page.captureScreenshot produced no frame within ${wiring.screenshotTimeoutMs}ms.`,
					),
			);
			await writeBinaryFile(filePath, decodeBase64(capture.data as string));
		},
		evaluate: (expression) => answeredWithin(evaluateExpression(expression), 'an evaluation'),
		waitForExpression: async (expression, timeoutMs) => {
			await waitForInPagePredicate({
				predicateExpression: `!!(${expression})`,
				timeoutMs,
				describeTimeout: () => `waitForExpression timed out after ${timeoutMs}ms.`,
				evaluateExpression,
				onExecutionContextGone: subscribeExecutionContextGone,
			});
		},
		click: async (selector, timeoutMs) => {
			// The actionability probe waits in-page and resolves the
			// scrolled-into-view click point for the dispatch below.
			const clickPoint = (await waitForInPagePredicate({
				predicateExpression: clickPointExpression(selector),
				timeoutMs,
				describeTimeout: () =>
					`click('${selector}') timed out after ${timeoutMs}ms: no visible, enabled element matched.`,
				evaluateExpression,
				onExecutionContextGone: subscribeExecutionContextGone,
			})) as { x: number; y: number };
			const dispatchedAt = Date.now();
			const mouseEvent = {
				x: clickPoint.x,
				y: clickPoint.y,
				button: 'left',
				clickCount: 1,
			};
			// Press and release are pipelined: CDP handles a session's commands
			// in arrival order, so the release needs no round-trip wait behind
			// the press. Promise.all still surfaces either command's failure.
			const pressed = pageConnection.send('Input.dispatchMouseEvent', {
				...mouseEvent,
				type: 'mousePressed',
			});
			const released = pageConnection.send('Input.dispatchMouseEvent', {
				...mouseEvent,
				type: 'mouseReleased',
			});
			await answeredUnlessCrashed(Promise.all([pressed, released]));
			return { dispatchedAt };
		},
		type: async (selector, text, options, timeoutMs) => {
			const target = (await waitForInPagePredicate({
				predicateExpression: focusTargetExpression(selector, {
					rejectReadonly: true,
					clear: options.clear,
				}),
				timeoutMs,
				describeTimeout: () =>
					`type('${selector}') timed out after ${timeoutMs}ms: no visible, enabled, writable element matched.`,
				evaluateExpression,
				onExecutionContextGone: subscribeExecutionContextGone,
			})) as { password?: boolean };
			const dispatchedAt = Date.now();
			if (options.keyEvents) {
				// Every character's down/up pair is pipelined on the session
				// socket: CDP handles a session's commands in arrival order, so
				// no round trip is paid between characters. Chrome synthesizes
				// the char event from a keyDown that carries text.
				const frames: Array<Promise<unknown>> = [];
				for (const character of text) {
					const { key, code, windowsVirtualKeyCode } = printableKeyCode(character);
					frames.push(
						pageConnection.send('Input.dispatchKeyEvent', {
							type: 'keyDown',
							text: character,
							unmodifiedText: character,
							key,
							code,
							windowsVirtualKeyCode,
						}),
						pageConnection.send('Input.dispatchKeyEvent', {
							type: 'keyUp',
							key,
							code,
							windowsVirtualKeyCode,
						}),
					);
				}
				await Promise.all(frames);
			} else {
				// One editing operation: fires beforeinput/input but no key events.
				await pageConnection.send('Input.insertText', { text });
			}
			return { passwordField: target.password === true, dispatchedAt };
		},
		hover: async (selector, modifiers, timeoutMs) => {
			const hoverPoint = (await waitForInPagePredicate({
				predicateExpression: clickPointExpression(selector),
				timeoutMs,
				describeTimeout: () =>
					`hover('${selector}') timed out after ${timeoutMs}ms: no visible, enabled element matched.`,
				evaluateExpression,
				onExecutionContextGone: subscribeExecutionContextGone,
			})) as { x: number; y: number };
			const dispatchedAt = Date.now();
			await pageConnection.send('Input.dispatchMouseEvent', {
				type: 'mouseMoved',
				x: hoverPoint.x,
				y: hoverPoint.y,
				button: 'none',
				buttons: 0,
				modifiers,
			});
			return { dispatchedAt };
		},
		press: async (selector, key, modifiers, timeoutMs) => {
			const { named, printable } = resolveKey(key);
			await waitForInPagePredicate({
				predicateExpression: focusTargetExpression(selector, {
					rejectReadonly: false,
					clear: false,
				}),
				timeoutMs,
				describeTimeout: () =>
					`press('${selector}') timed out after ${timeoutMs}ms: no visible, enabled element matched.`,
				evaluateExpression,
				onExecutionContextGone: subscribeExecutionContextGone,
			});
			const dispatchedAt = Date.now();
			const activeModifiers = MODIFIER_KEYS.filter((entry) => (modifiers & entry.bit) !== 0);
			// Ctrl/Meta chords must never carry text, or Chrome inserts the
			// character in addition to firing the shortcut.
			const chordSuppressesText = (modifiers & 2) !== 0 || (modifiers & 4) !== 0;
			const frames: Array<Promise<unknown>> = [];
			let accumulatedMask = 0;
			for (const modifier of activeModifiers) {
				accumulatedMask |= modifier.bit;
				frames.push(
					pageConnection.send('Input.dispatchKeyEvent', {
						type: 'rawKeyDown',
						key: modifier.key,
						code: modifier.code,
						windowsVirtualKeyCode: modifier.windowsVirtualKeyCode,
						modifiers: accumulatedMask,
					}),
				);
			}
			const mainKeyEvent = {
				key: named.key,
				code: named.code,
				windowsVirtualKeyCode: named.windowsVirtualKeyCode,
				modifiers,
			};
			frames.push(
				pageConnection.send('Input.dispatchKeyEvent', {
					...mainKeyEvent,
					...(printable && !chordSuppressesText
						? { type: 'keyDown', text: named.key, unmodifiedText: named.key }
						: { type: 'rawKeyDown' }),
				}),
				pageConnection.send('Input.dispatchKeyEvent', { ...mainKeyEvent, type: 'keyUp' }),
			);
			for (const modifier of [...activeModifiers].reverse()) {
				accumulatedMask &= ~modifier.bit;
				frames.push(
					pageConnection.send('Input.dispatchKeyEvent', {
						type: 'keyUp',
						key: modifier.key,
						code: modifier.code,
						windowsVirtualKeyCode: modifier.windowsVirtualKeyCode,
						modifiers: accumulatedMask,
					}),
				);
			}
			await Promise.all(frames);
			return { dispatchedAt };
		},
		drag: async (from, to, steps, timeoutMs) => {
			const start = (await waitForInPagePredicate({
				predicateExpression: clickPointExpression(from),
				timeoutMs,
				describeTimeout: () =>
					`drag('${from}') timed out after ${timeoutMs}ms: no visible, enabled source element matched.`,
				evaluateExpression,
				onExecutionContextGone: subscribeExecutionContextGone,
			})) as { x: number; y: number };
			// The target probe runs after the source probe on purpose: the
			// source's scrollIntoView may have moved the target's coordinates.
			const end =
				typeof to === 'string'
					? ((await waitForInPagePredicate({
							predicateExpression: clickPointExpression(to),
							timeoutMs,
							describeTimeout: () =>
								`drag('${from}' -> '${to}') timed out after ${timeoutMs}ms: no visible, enabled target element matched.`,
							evaluateExpression,
							onExecutionContextGone: subscribeExecutionContextGone,
						})) as { x: number; y: number })
					: to;
			// One pipelined pointer sequence. Intermediate moves are mandatory:
			// drag libraries track only after movement past a threshold, so a
			// bare press/release pair silently does nothing.
			const dispatchedAt = Date.now();
			const moveCount = Math.max(1, steps);
			const frames: Array<Promise<unknown>> = [
				pageConnection.send('Input.dispatchMouseEvent', {
					type: 'mouseMoved',
					x: start.x,
					y: start.y,
					button: 'none',
					buttons: 0,
				}),
				pageConnection.send('Input.dispatchMouseEvent', {
					type: 'mousePressed',
					x: start.x,
					y: start.y,
					button: 'left',
					buttons: 1,
					clickCount: 1,
				}),
			];
			for (let index = 1; index <= moveCount; index++) {
				frames.push(
					pageConnection.send('Input.dispatchMouseEvent', {
						type: 'mouseMoved',
						x: start.x + ((end.x - start.x) * index) / moveCount,
						y: start.y + ((end.y - start.y) * index) / moveCount,
						button: 'left',
						buttons: 1,
					}),
				);
			}
			frames.push(
				pageConnection.send('Input.dispatchMouseEvent', {
					type: 'mouseReleased',
					x: end.x,
					y: end.y,
					button: 'left',
					buttons: 0,
					clickCount: 1,
				}),
			);
			await Promise.all(frames);
			return { dispatchedAt };
		},
		scroll: async (target, deltaX, deltaY, gesture, timeoutMs) => {
			const point = (await waitForInPagePredicate({
				predicateExpression: scrollPointExpression(target),
				timeoutMs,
				describeTimeout: () =>
					`scroll(${target === null ? 'page' : `'${target}'`}) timed out after ${timeoutMs}ms: no visible element matched.`,
				evaluateExpression,
				onExecutionContextGone: subscribeExecutionContextGone,
			})) as { x: number; y: number; before: number };
			const dispatchedAt = Date.now();
			if (gesture) {
				// A real compositor gesture with momentum; the command resolves
				// only when the gesture completes. Spec sign is "positive to
				// scroll up" — inverted from wheel deltas — normalized here so
				// boxes only ever see wheel semantics.
				await pageConnection.send('Input.synthesizeScrollGesture', {
					x: point.x,
					y: point.y,
					xDistance: -deltaX || 0,
					yDistance: -deltaY || 0,
				});
			} else {
				await pageConnection.send('Input.dispatchMouseEvent', {
					type: 'mouseWheel',
					x: point.x,
					y: point.y,
					deltaX,
					deltaY,
				});
			}
			// Event-driven confirmation that something scrolled, never a sleep.
			await waitForInPagePredicate({
				predicateExpression: scrollChangedExpression(target, point.before),
				timeoutMs,
				describeTimeout: () =>
					`scroll(${target === null ? 'page' : `'${target}'`}) dispatched but nothing scrolled within ${timeoutMs}ms.`,
				evaluateExpression,
				onExecutionContextGone: subscribeExecutionContextGone,
			});
			return { dispatchedAt };
		},
		controls: async (roles) => {
			const tree = await pageConnection.send('Accessibility.getFullAXTree');
			const wanted = new Set(roles);
			const matches = ((tree.nodes as AxNode[] | undefined) ?? []).filter(
				(node) =>
					node.ignored !== true &&
					node.backendDOMNodeId !== undefined &&
					wanted.has(String(node.role?.value ?? '')),
			);
			const controls = await Promise.all(
				matches.map(async (node): Promise<PageControl | null> => {
					const selector = await uniqueSelectorForNode(node.backendDOMNodeId!);
					if (selector === null) {
						return null;
					}
					const disabled = (node.properties ?? []).some(
						(property) =>
							property.name === 'disabled' && property.value?.value === true,
					);
					return {
						role: String(node.role?.value ?? ''),
						name: String(node.name?.value ?? ''),
						selector,
						disabled,
					};
				}),
			);
			await pageConnection
				.send('Runtime.releaseObjectGroup', { objectGroup: CONTROLS_OBJECT_GROUP })
				.catch(() => undefined);
			return controls.filter((control): control is PageControl => control !== null);
		},
		onConsoleMessage: (listener) => {
			pageConnection.on('Runtime.consoleAPICalled', (params) => {
				const args = (params.args as CdpRemoteObject[] | undefined) ?? [];
				listener({
					level: (params.type as string | undefined) ?? 'log',
					text: args.map(consoleArgumentText).join(' '),
				});
			});
		},
		onPageError: (listener) => {
			pageConnection.on('Runtime.exceptionThrown', (params) => {
				const details = (params.exceptionDetails ?? {}) as CdpExceptionDetails;
				listener({ message: pageExceptionMessage(details) });
			});
			const reportCrash = (error: PageUnansweredError): void => {
				crashListeners.delete(reportCrash);
				listener({ message: error.message });
			};
			if (crashed !== null) {
				reportCrash(crashed);
			} else {
				crashListeners.add(reportCrash);
			}
		},
		onRequestFailed: (listener) => {
			pageConnection.on('Network.loadingFailed', (params) => {
				const requestId = params.requestId as string;
				const request = inflightRequests.get(requestId);
				if (request === undefined) {
					return;
				}
				inflightRequests.delete(requestId);
				const errorText = params.errorText as string | undefined;
				request.endTimeMs = Number(params.timestamp ?? 0) * 1000;
				request.failedReason =
					errorText === undefined || errorText === '' ? null : errorText;
				emitNetworkRequest(request);
				listener({
					url: request.url,
					method: request.method,
					reason: errorText === undefined || errorText === '' ? null : errorText,
				});
			});
		},
		onNetworkRequest: (listener) => {
			networkRequestListeners.add(listener);
		},
		onRequestActivity: (listener) => {
			requestActivityListeners.add(listener);
		},
		emulateNetwork: async (conditions) => {
			await pageConnection.send('Network.emulateNetworkConditions', {
				offline: conditions.offline ?? false,
				latency: conditions.latencyMs,
				downloadThroughput: conditions.downloadThroughputBytesPerSecond,
				uploadThroughput: conditions.uploadThroughputBytesPerSecond,
				...(conditions.connectionType ? { connectionType: conditions.connectionType } : {}),
			});
		},
		clearNetworkEmulation: async () => {
			await pageConnection.send('Network.emulateNetworkConditions', {
				offline: false,
				latency: 0,
				downloadThroughput: -1,
				uploadThroughput: -1,
			});
		},
		onNavigated: (listener) => {
			pageConnection.on('Page.frameNavigated', (params) => {
				const frame = params.frame as { parentId?: string; url?: string } | undefined;
				if (frame?.parentId === undefined && frame?.url !== undefined) {
					listener(frame.url, 'document');
				}
			});
			// Same-document navigations (history.pushState, hash changes) are
			// real navigations to a box even though no document loads.
			pageConnection.on('Page.navigatedWithinDocument', (params) => {
				const frameId = params.frameId as string | undefined;
				if (frameId === mainFrameId) {
					listener((params.url as string | undefined) ?? '', 'same-document');
				}
			});
		},
		close: async () => {
			try {
				await browserConnection.send('Target.closeTarget', { targetId });
			} finally {
				// Detaches the page's session locally. This must never close the
				// shared browser socket — every other page rides it too.
				pageConnection.close();
			}
		},
	};
}

/**
 * A browser-level CDP connection that mints per-context sessions. One
 * connection serves many WitnessBrowserSessions over the lifetime of the
 * pooled browser process.
 */
export type CdpBrowserConnection = {
	/**
	 * Creates one isolated browsing state (cookies/storage/cache) and adapts
	 * it as a WitnessBrowserSession. The browser context IS the session:
	 * closing the session disposes the context only — the browser process
	 * belongs to the pool and outlives every session.
	 */
	createContextSession(): Promise<WitnessBrowserSession>;
	/** Closes the browser-level socket; the process is owned by `endpoint.shutdown()`. */
	close(): void;
};

export type ConnectCdpBrowserOptions = {
	/** Fires when the browser-level socket closes — process death included. */
	onConnectionLost?(): void;
	/** Injectable transport for unit tests; defaults to the real WebSocket. */
	openSocket?(url: string): Promise<CdpSocket>;
	/** Bound on a page content read or evaluation. Default `PAGE_ANSWER_TIMEOUT_MS`. */
	pageAnswerTimeoutMs?: number;
	/** Bound on a screenshot capture. Default `SCREENSHOT_TIMEOUT_MS`. */
	screenshotTimeoutMs?: number;
};

export async function connectCdpBrowser(
	endpoint: LaunchedBrowserEndpoint,
	options: ConnectCdpBrowserOptions = {},
): Promise<CdpBrowserConnection> {
	const openSocket = options.openSocket ?? openCdpSocket;
	const browserSocket = await openSocket(endpoint.webSocketDebuggerUrl);
	if (options.onConnectionLost !== undefined) {
		browserSocket.onClose(options.onConnectionLost);
	}
	const browserConnection = createCdpConnection(browserSocket);

	const createContextSession = async (): Promise<WitnessBrowserSession> => {
		const created = await browserConnection.send('Target.createBrowserContext');
		const browserContextId = created.browserContextId as string;
		return {
			newPage: async () => {
				const target = await browserConnection.send('Target.createTarget', {
					url: 'about:blank',
					browserContextId,
				});
				const targetId = target.targetId as string;
				// flatten: true multiplexes the page over this one browser
				// socket as sessionId-tagged frames — no per-page WebSocket.
				const attached = await browserConnection.send('Target.attachToTarget', {
					targetId,
					flatten: true,
				});
				const pageConnection = browserConnection.session(attached.sessionId as string);
				return createCdpPage({
					pageConnection,
					browserConnection,
					targetId,
					writeBinaryFile: endpoint.writeBinaryFile,
					pageAnswerTimeoutMs: options.pageAnswerTimeoutMs ?? PAGE_ANSWER_TIMEOUT_MS,
					screenshotTimeoutMs: options.screenshotTimeoutMs ?? SCREENSHOT_TIMEOUT_MS,
				});
			},
			close: async () => {
				// Disposing the context wipes this session's cookies/storage and
				// closes its remaining targets. Never Browser.close and never
				// endpoint.shutdown() here — the process is shared by the pool
				// and only the pool (or the interrupt handler) may end it.
				await browserConnection.send('Target.disposeBrowserContext', {
					browserContextId,
				});
			},
		};
	};

	return {
		createContextSession,
		close: () => browserConnection.close(),
	};
}
