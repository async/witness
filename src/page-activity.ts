/**
 * Interaction reactions: what the page did after one interaction the box
 * performed. An always-on recorder runs inside every document (input events
 * with their next paint, DOM mutations, layout shifts, long tasks); the host
 * keeps request and navigation activity. `computeInteractionReaction` joins
 * both into the receipt's `reaction` block. Pure and runtime-agnostic.
 */

/** In-page global that owns the activity recorder for one document. */
export const PAGE_ACTIVITY_GLOBAL = '__witnessActivity';

/**
 * How long the page must stay quiet (no DOM change, no pending request) after
 * an interaction before it counts as settled. Matches the edit quiet window.
 */
export const DEFAULT_SETTLE_QUIET_MS = 500;

/** Request types that stay open by design and never block settling. */
const LONG_LIVED_RESOURCE_TYPES = new Set(['EventSource', 'WebSocket']);

export function isLongLivedResourceType(resourceType: string | null): boolean {
	return resourceType !== null && LONG_LIVED_RESOURCE_TYPES.has(resourceType);
}

/**
 * The recorder installed into every new document before page scripts run.
 * Buffers are capped so a long-lived page cannot grow them without bound.
 */
export function pageActivityRecorderScript(): string {
	return `(() => {
	if (window.${PAGE_ACTIVITY_GLOBAL}) { return; }
	const CAP = 5000;
	const INPUTS_PER_MARK = 50;
	const origin = performance.timeOrigin;
	const now = () => origin + performance.now();
	const push = (list, entry) => {
		list.push(entry);
		if (list.length > CAP) { list.splice(0, list.length - CAP); }
	};
	const state = { markId: null, markInputs: 0, target: null, inputs: [], mutations: [], shifts: [], longTasks: [] };
	const describe = (node) => {
		if (!node || node.nodeType !== 1) { return node ? node.nodeName.toLowerCase() : '(removed)'; }
		let text = node.tagName.toLowerCase();
		if (node.id) { text += '#' + node.id; }
		else if (typeof node.className === 'string' && node.className.trim() !== '') {
			text += '.' + node.className.trim().split(/\\s+/).join('.');
		}
		return text;
	};
	const onInput = (event) => {
		if (!event.isTrusted || state.markId === null || state.markInputs >= INPUTS_PER_MARK) { return; }
		state.markInputs += 1;
		if (state.target === null && event.target && typeof WeakRef === 'function') {
			state.target = new WeakRef(event.target);
		}
		const entry = { mark: state.markId, type: event.type, at: origin + event.timeStamp, paintAt: null };
		push(state.inputs, entry);
		// rAF runs before the next paint; a message posted from it lands after that paint.
		requestAnimationFrame(() => {
			const channel = new MessageChannel();
			channel.port1.onmessage = () => { entry.paintAt = now(); };
			channel.port2.postMessage(null);
		});
	};
	for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'keydown', 'keyup', 'input', 'wheel', 'pointermove', 'mousemove']) {
		window.addEventListener(type, onInput, true);
	}
	new MutationObserver(() => { push(state.mutations, now()); }).observe(document, {
		subtree: true, childList: true, attributes: true, characterData: true,
	});
	const observe = (type, onEntry) => {
		try {
			new PerformanceObserver((list) => { for (const entry of list.getEntries()) { onEntry(entry); } })
				.observe({ type, buffered: true });
		} catch {}
	};
	observe('layout-shift', (entry) => {
		const target = state.target === null ? null : state.target.deref() ?? null;
		const sources = Array.from(entry.sources || []);
		const isInsideTarget = (node) => target !== null && !!node && (node === target || target.contains(node));
		push(state.shifts, {
			value: entry.value,
			at: origin + entry.startTime,
			outsideTarget: sources.length === 0 || sources.some((source) => !isInsideTarget(source.node)),
			sources: sources.map((source) => describe(source.node)),
		});
	});
	observe('longtask', (entry) => {
		push(state.longTasks, { at: origin + entry.startTime, durationMs: entry.duration });
	});
	window.${PAGE_ACTIVITY_GLOBAL} = {
		mark(id) {
			state.markId = id;
			state.markInputs = 0;
			state.target = null;
			return now();
		},
		read(since) {
			return {
				now: now(),
				inputs: state.inputs.filter((entry) => entry.at >= since),
				mutations: state.mutations.filter((at) => at >= since),
				shifts: state.shifts.filter((entry) => entry.at >= since),
				longTasks: state.longTasks.filter((entry) => entry.at + entry.durationMs >= since),
			};
		},
	};
})()`;
}

/**
 * Starts attributing input events to a new interaction. With `previousSince`,
 * it also returns the activity recorded since then, so the previous
 * interaction keeps its in-page evidence even if this one replaces the
 * document.
 */
export function markInteractionExpression(
	interactionId: string,
	previousSince: number | null,
): string {
	const recorder = `window.${PAGE_ACTIVITY_GLOBAL}`;
	const previous = previousSince === null ? 'null' : `${recorder}.read(${previousSince})`;
	return `(${recorder} ? { previous: ${previous}, markedAt: ${recorder}.mark(${JSON.stringify(interactionId)}) } : null)`;
}

export function readPageActivityExpression(since: number): string {
	return `(window.${PAGE_ACTIVITY_GLOBAL} ? window.${PAGE_ACTIVITY_GLOBAL}.read(${since}) : null)`;
}

/** What the in-page recorder hands back; times are epoch milliseconds. */
export type PageActivitySnapshot = {
	now: number;
	inputs: Array<{ mark: string; type: string; at: number; paintAt: number | null }>;
	mutations: number[];
	shifts: Array<{ value: number; at: number; outsideTarget: boolean; sources: string[] }>;
	longTasks: Array<{ at: number; durationMs: number }>;
};

export const EMPTY_PAGE_ACTIVITY: PageActivitySnapshot = {
	now: 0,
	inputs: [],
	mutations: [],
	shifts: [],
	longTasks: [],
};

export function asPageActivitySnapshot(value: unknown): PageActivitySnapshot {
	if (value === null || typeof value !== 'object') {
		return EMPTY_PAGE_ACTIVITY;
	}
	const snapshot = value as Partial<PageActivitySnapshot>;
	return {
		now: typeof snapshot.now === 'number' ? snapshot.now : 0,
		inputs: Array.isArray(snapshot.inputs) ? snapshot.inputs : [],
		mutations: Array.isArray(snapshot.mutations) ? snapshot.mutations : [],
		shifts: Array.isArray(snapshot.shifts) ? snapshot.shifts : [],
		longTasks: Array.isArray(snapshot.longTasks) ? snapshot.longTasks : [],
	};
}

/** One request as the host saw it start (and maybe finish), epoch milliseconds. */
export type HostRequestActivity = {
	requestId: string;
	url: string;
	method: string;
	resourceType: string | null;
	startedAt: number;
	endedAt: number | null;
};

export type HostNavigationActivity = {
	url: string;
	kind: 'document' | 'same-document';
	at: number;
};

/** A request an interaction caused, as recorded in its reaction. */
export type ReactionRequest = {
	method: string;
	url: string;
	resourceType: string | null;
};

/** The same method and URL requested more than once by one interaction. */
export type DuplicateRequest = {
	method: string;
	url: string;
	count: number;
};

export type ReactionLayoutShift = {
	value: number;
	/** Milliseconds after the interaction started. */
	atMs: number;
	sources: string[];
};

export type ReactionLongTask = {
	/** Milliseconds after the interaction started. */
	atMs: number;
	durationMs: number;
};

/**
 * What the page did after one interaction, from the moment the input was
 * dispatched until the page settled (or the next interaction started).
 */
export type InteractionReaction = {
	/** True when the interaction loaded a new document (a full reload or page load). */
	documentReplaced: boolean;
	navigations: Array<{ url: string; kind: 'document' | 'same-document' }>;
	requests: ReactionRequest[];
	duplicateRequests: DuplicateRequest[];
	/** Summed layout-shift score of shifts that moved anything outside the pressed element. */
	layoutShift: number;
	layoutShifts: ReactionLayoutShift[];
	/** From the first input event to the first paint after the last input event ran; null when no paint was observed. */
	nextPaintMs: number | null;
	/** From dispatch to the last DOM change or request end before a quiet period; null when the page never settled. */
	settledMs: number | null;
	/** The quiet period `settledMs` was judged with. */
	quietMs: number;
	longTasks: ReactionLongTask[];
};

export type ReactionInput = {
	interactionId: string;
	/** Host epoch ms when the input dispatch started. */
	startedAt: number;
	/** Host epoch ms when the reaction window closed. */
	windowEnd: number;
	quietMs: number;
	page: PageActivitySnapshot;
	requests: readonly HostRequestActivity[];
	navigations: readonly HostNavigationActivity[];
};

function roundMs(value: number): number {
	return Math.round(value * 10) / 10;
}

/**
 * The first moment after `startedAt` from which the page stayed quiet for
 * `quietMs`: no DOM change, request start or request end, and no ordinary
 * request pending. Returns null when no such moment fits inside the window.
 */
function findSettlePoint(input: ReactionInput, mutations: readonly number[]): number | null {
	const { startedAt, windowEnd, quietMs } = input;
	const ordinaryRequests = input.requests.filter(
		(request) => !isLongLivedResourceType(request.resourceType),
	);
	const activity = [
		...mutations,
		...input.navigations.map((navigation) => navigation.at),
		...ordinaryRequests.flatMap((request) =>
			request.endedAt === null ? [request.startedAt] : [request.startedAt, request.endedAt],
		),
	]
		.filter((at) => at >= startedAt && at <= windowEnd)
		.sort((left, right) => left - right);
	const isPendingAt = (at: number): boolean =>
		ordinaryRequests.some(
			(request) =>
				request.startedAt <= at && (request.endedAt === null || request.endedAt > at),
		);
	const candidates = [startedAt, ...activity];
	for (const candidate of candidates) {
		if (candidate + quietMs > windowEnd) {
			return null;
		}
		const nextActivity = activity.find((at) => at > candidate);
		const quietUntilNext = nextActivity === undefined || nextActivity > candidate + quietMs;
		if (quietUntilNext && !isPendingAt(candidate)) {
			return candidate;
		}
	}
	return null;
}

export function computeInteractionReaction(input: ReactionInput): InteractionReaction {
	const { interactionId, startedAt, windowEnd, quietMs, page } = input;
	const settleAt = findSettlePoint(input, page.mutations);
	const reactionEnd = settleAt === null ? windowEnd : Math.min(windowEnd, settleAt + quietMs);
	const isInWindow = (at: number): boolean => at >= startedAt && at <= reactionEnd;

	const navigations = input.navigations
		.filter((navigation) => isInWindow(navigation.at))
		.map((navigation) => ({ url: navigation.url, kind: navigation.kind }));
	const requests = input.requests
		.filter((request) => isInWindow(request.startedAt))
		.map((request) => ({
			method: request.method,
			url: request.url,
			resourceType: request.resourceType,
		}));
	const requestCounts = new Map<string, DuplicateRequest>();
	for (const request of requests) {
		const key = `${request.method} ${request.url}`;
		const entry = requestCounts.get(key) ?? {
			method: request.method,
			url: request.url,
			count: 0,
		};
		entry.count += 1;
		requestCounts.set(key, entry);
	}
	const duplicateRequests = [...requestCounts.values()].filter((entry) => entry.count > 1);

	const layoutShifts = page.shifts
		.filter((shift) => shift.outsideTarget && isInWindow(shift.at))
		.map((shift) => ({
			value: shift.value,
			atMs: roundMs(shift.at - startedAt),
			sources: shift.sources,
		}));
	const layoutShift =
		Math.round(layoutShifts.reduce((total, shift) => total + shift.value, 0) * 10_000) / 10_000;

	const inputs = page.inputs.filter((entry) => entry.mark === interactionId);
	const firstInputAt = inputs.length === 0 ? null : Math.min(...inputs.map((entry) => entry.at));
	const paints = inputs.map((entry) => entry.paintAt);
	const nextPaintMs =
		firstInputAt === null || paints.some((paintAt) => paintAt === null)
			? null
			: roundMs(Math.max(...(paints as number[])) - firstInputAt);

	const longTasks = page.longTasks
		.filter((task) => task.at + task.durationMs >= startedAt && task.at <= reactionEnd)
		.map((task) => ({
			atMs: roundMs(task.at - startedAt),
			durationMs: roundMs(task.durationMs),
		}));

	return {
		documentReplaced: navigations.some((navigation) => navigation.kind === 'document'),
		navigations,
		requests,
		duplicateRequests,
		layoutShift,
		layoutShifts,
		nextPaintMs,
		settledMs: settleAt === null ? null : roundMs(settleAt - startedAt),
		quietMs,
		longTasks,
	};
}
