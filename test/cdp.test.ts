import { describe, expect, test } from 'vitest';
import { PageUnansweredError } from '../src/browser.ts';
import type {
	BrowserNetworkRequest,
	BrowserRequestActivity,
	WitnessBrowserSession,
} from '../src/browser.ts';
import { stopBrowserProcess } from '../src/cli/browser-launch.ts';
import {
	discoverBrowserExecutable,
	knownBrowserExecutables,
	playwrightCacheExecutables,
} from '../src/cli/browser-discovery.ts';
import { createHostBrowser } from '../src/cli/browser-host.ts';
import {
	buildInPageWaitExpression,
	clickPointExpression,
	composePageContent,
	connectCdpBrowser,
	consoleArgumentText,
	initiatorFrames,
	PAGE_ANSWER_TIMEOUT_MS,
	SCREENSHOT_TIMEOUT_MS,
	WAIT_TIMED_OUT_SENTINEL,
	waitForInPagePredicate,
} from '../src/cli/cdp-browser.ts';
import type { CdpBrowserConnection, LaunchedBrowserEndpoint } from '../src/cli/cdp-browser.ts';
import { createCdpConnection } from '../src/cli/cdp-client.ts';
import type { CdpSocket } from '../src/cli/cdp-client.ts';

function envFrom(values: Record<string, string>): (name: string) => string | undefined {
	return (name) => values[name];
}

describe('browser discovery', () => {
	test('macOS candidates cover Chrome, Edge, and Chromium app binaries', () => {
		const candidates = knownBrowserExecutables('darwin', envFrom({ HOME: '/Users/dev' }));
		expect(candidates).toContain(
			'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		);
		expect(candidates).toContain(
			'/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
		);
		expect(candidates).toContain('/Applications/Chromium.app/Contents/MacOS/Chromium');
		// Per-user installs are still discoverable.
		expect(candidates).toContain(
			'/Users/dev/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		);
	});

	test('Linux candidates pair every PATH directory with every known binary name', () => {
		const candidates = knownBrowserExecutables(
			'linux',
			envFrom({ PATH: '/usr/bin:/usr/local/bin' }),
		);
		expect(candidates).toContain('/usr/bin/google-chrome');
		expect(candidates).toContain('/usr/bin/google-chrome-stable');
		expect(candidates).toContain('/usr/bin/chromium');
		expect(candidates).toContain('/usr/bin/chromium-browser');
		expect(candidates).toContain('/usr/bin/microsoft-edge');
		expect(candidates).toContain('/usr/local/bin/google-chrome');
		// Chrome's package install location is covered even when off PATH.
		expect(candidates).toContain('/opt/google/chrome/chrome');
	});

	test('Windows candidates come from Program Files x2 and LocalAppData', () => {
		const candidates = knownBrowserExecutables(
			'windows',
			envFrom({
				PROGRAMFILES: 'C:\\Program Files',
				'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
				LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
			}),
		);
		expect(candidates).toContain('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
		expect(candidates).toContain(
			'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
		);
		expect(candidates).toContain(
			'C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
		);
		expect(candidates).toContain(
			'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
		);
	});

	test('returns the first known candidate that exists on disk', async () => {
		const executable = await discoverBrowserExecutable({
			platform: 'linux',
			readEnv: envFrom({ PATH: '/usr/bin' }),
			isExecutableFile: (filePath) => Promise.resolve(filePath === '/usr/bin/chromium'),
		});
		expect(executable).toBe('/usr/bin/chromium');
	});

	test('an explicit WITNESS_BROWSER_PATH override wins over known paths', async () => {
		const executable = await discoverBrowserExecutable({
			platform: 'darwin',
			readEnv: envFrom({ WITNESS_BROWSER_PATH: '/opt/custom/chrome' }),
			isExecutableFile: (filePath) => Promise.resolve(filePath === '/opt/custom/chrome'),
		});
		expect(executable).toBe('/opt/custom/chrome');
	});

	test('a missing WITNESS_BROWSER_PATH override fails closed instead of falling through', async () => {
		await expect(
			discoverBrowserExecutable({
				platform: 'darwin',
				readEnv: envFrom({ WITNESS_BROWSER_PATH: '/opt/custom/chrome' }),
				isExecutableFile: () => Promise.resolve(false),
			}),
		).rejects.toThrow(/WITNESS_BROWSER_PATH.*\/opt\/custom\/chrome/s);
	});

	test('no browser anywhere fails closed with an actionable install message', async () => {
		await expect(
			discoverBrowserExecutable({
				platform: 'darwin',
				readEnv: envFrom({}),
				isExecutableFile: () => Promise.resolve(false),
			}),
		).rejects.toThrow(/Install Google Chrome, Microsoft Edge, or Chromium/);
	});
});

describe('playwright cache fallback', () => {
	function cacheListing(values: Record<string, string[]>): (dir: string) => Promise<string[]> {
		return (dir) => {
			const names = values[dir];
			if (names === undefined) {
				return Promise.reject(new Error(`ENOENT: ${dir}`));
			}
			return Promise.resolve(names);
		};
	}

	test('macOS cache yields full-Chromium app binaries for both mac layouts', async () => {
		const candidates = await playwrightCacheExecutables(
			'darwin',
			envFrom({ HOME: '/Users/dev' }),
			cacheListing({
				'/Users/dev/Library/Caches/ms-playwright': ['chromium-1181', 'ffmpeg-1011'],
			}),
		);
		expect(candidates).toEqual([
			'/Users/dev/Library/Caches/ms-playwright/chromium-1181/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
			'/Users/dev/Library/Caches/ms-playwright/chromium-1181/chrome-mac/Chromium.app/Contents/MacOS/Chromium',
		]);
	});

	test('Linux cache prefers XDG_CACHE_HOME and falls back to ~/.cache', async () => {
		const fromXdg = await playwrightCacheExecutables(
			'linux',
			envFrom({ HOME: '/home/dev', XDG_CACHE_HOME: '/custom/cache' }),
			cacheListing({ '/custom/cache/ms-playwright': ['chromium-1181'] }),
		);
		expect(fromXdg).toEqual(['/custom/cache/ms-playwright/chromium-1181/chrome-linux/chrome']);

		const fromHome = await playwrightCacheExecutables(
			'linux',
			envFrom({ HOME: '/home/dev' }),
			cacheListing({ '/home/dev/.cache/ms-playwright': ['chromium-1181'] }),
		);
		expect(fromHome).toEqual([
			'/home/dev/.cache/ms-playwright/chromium-1181/chrome-linux/chrome',
		]);
	});

	test('Windows cache resolves under LOCALAPPDATA', async () => {
		const candidates = await playwrightCacheExecutables(
			'windows',
			envFrom({ LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }),
			cacheListing({
				'C:\\Users\\dev\\AppData\\Local\\ms-playwright': ['chromium-1181'],
			}),
		);
		expect(candidates).toEqual([
			'C:\\Users\\dev\\AppData\\Local\\ms-playwright\\chromium-1181\\chrome-win\\chrome.exe',
		]);
	});

	test('the highest revision wins numerically, not lexicographically', async () => {
		const candidates = await playwrightCacheExecutables(
			'linux',
			envFrom({ HOME: '/home/dev' }),
			cacheListing({
				'/home/dev/.cache/ms-playwright': ['chromium-999', 'chromium-1181'],
			}),
		);
		expect(candidates[0]).toBe(
			'/home/dev/.cache/ms-playwright/chromium-1181/chrome-linux/chrome',
		);
		expect(candidates[1]).toBe(
			'/home/dev/.cache/ms-playwright/chromium-999/chrome-linux/chrome',
		);
	});

	test('headless shells and non-chromium downloads are never candidates', async () => {
		// chromium_headless_shell-* cannot run headed, so it is not a
		// full-feature substitute — discovery skips it deliberately.
		const candidates = await playwrightCacheExecutables(
			'linux',
			envFrom({ HOME: '/home/dev' }),
			cacheListing({
				'/home/dev/.cache/ms-playwright': [
					'chromium_headless_shell-1181',
					'firefox-1495',
					'webkit-2215',
					'ffmpeg-1011',
				],
			}),
		);
		expect(candidates).toEqual([]);
	});

	test('a missing cache directory yields no candidates instead of failing', async () => {
		const candidates = await playwrightCacheExecutables(
			'darwin',
			envFrom({ HOME: '/Users/dev' }),
			cacheListing({}),
		);
		expect(candidates).toEqual([]);
	});

	test('a system browser still wins over the playwright cache', async () => {
		const cachedChromium =
			'/Users/dev/Library/Caches/ms-playwright/chromium-1181/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium';
		const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
		const executable = await discoverBrowserExecutable({
			platform: 'darwin',
			readEnv: envFrom({ HOME: '/Users/dev' }),
			isExecutableFile: (filePath) =>
				Promise.resolve(filePath === systemChrome || filePath === cachedChromium),
			listDirectoryNames: cacheListing({
				'/Users/dev/Library/Caches/ms-playwright': ['chromium-1181'],
			}),
		});
		expect(executable).toBe(systemChrome);
	});

	test('with no system browser, discovery falls back to the playwright cache', async () => {
		const cachedChromium =
			'/Users/dev/Library/Caches/ms-playwright/chromium-1181/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium';
		const executable = await discoverBrowserExecutable({
			platform: 'darwin',
			readEnv: envFrom({ HOME: '/Users/dev' }),
			isExecutableFile: (filePath) => Promise.resolve(filePath === cachedChromium),
			listDirectoryNames: cacheListing({
				'/Users/dev/Library/Caches/ms-playwright': ['chromium-1140', 'chromium-1181'],
			}),
		});
		expect(executable).toBe(cachedChromium);
	});

	test('WITNESS_BROWSER_PATH still fails closed even with a cached chromium', async () => {
		const cachedChromium =
			'/Users/dev/Library/Caches/ms-playwright/chromium-1181/chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium';
		await expect(
			discoverBrowserExecutable({
				platform: 'darwin',
				readEnv: envFrom({ HOME: '/Users/dev', WITNESS_BROWSER_PATH: '/typo/chrome' }),
				isExecutableFile: (filePath) => Promise.resolve(filePath === cachedChromium),
				listDirectoryNames: cacheListing({
					'/Users/dev/Library/Caches/ms-playwright': ['chromium-1181'],
				}),
			}),
		).rejects.toThrow(/WITNESS_BROWSER_PATH/);
	});
});

type SentMessage = {
	id: number;
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
};

/** In-memory CdpSocket: captures sends and lets the test push frames back. */
function createFakeSocket() {
	const sent: SentMessage[] = [];
	const messageListeners: Array<(data: string) => void> = [];
	const closeListeners: Array<() => void> = [];
	let closed = false;
	const socket: CdpSocket = {
		send: (data) => {
			sent.push(JSON.parse(data) as SentMessage);
		},
		close: () => {
			closed = true;
			for (const listener of closeListeners) {
				listener();
			}
		},
		onMessage: (listener) => {
			messageListeners.push(listener);
		},
		onClose: (listener) => {
			closeListeners.push(listener);
		},
	};
	const receive = (frame: Record<string, unknown>): void => {
		for (const listener of messageListeners) {
			listener(JSON.stringify(frame));
		}
	};
	return { socket, sent, receive, isClosed: () => closed };
}

describe('cdp connection', () => {
	test('correlates responses to calls by id, even out of order', async () => {
		const { socket, sent, receive } = createFakeSocket();
		const connection = createCdpConnection(socket);

		const first = connection.send('Page.navigate', { url: 'http://localhost/' });
		const second = connection.send('Runtime.evaluate', { expression: '1 + 1' });
		expect(sent).toHaveLength(2);
		expect(sent[0]!.method).toBe('Page.navigate');
		expect(sent[1]!.params).toEqual({ expression: '1 + 1' });

		receive({ id: sent[1]!.id, result: { result: { value: 2 } } });
		receive({ id: sent[0]!.id, result: { frameId: 'frame-1' } });

		expect(await first).toEqual({ frameId: 'frame-1' });
		expect(await second).toEqual({ result: { value: 2 } });
	});

	test('a CDP error response rejects with the method and message', async () => {
		const { socket, sent, receive } = createFakeSocket();
		const connection = createCdpConnection(socket);

		const call = connection.send('Page.navigate', { url: 'nope' });
		receive({ id: sent[0]!.id, error: { code: -32000, message: 'Cannot navigate' } });

		await expect(call).rejects.toThrow(/Page\.navigate.*Cannot navigate/);
	});

	test('events dispatch to every listener registered for the method', () => {
		const { socket, receive } = createFakeSocket();
		const connection = createCdpConnection(socket);

		const seen: unknown[] = [];
		connection.on('Page.loadEventFired', (params) => seen.push(params));
		connection.on('Page.loadEventFired', (params) => seen.push(params));
		connection.on('Runtime.consoleAPICalled', (params) => seen.push(params));

		receive({ method: 'Page.loadEventFired', params: { timestamp: 1 } });
		expect(seen).toEqual([{ timestamp: 1 }, { timestamp: 1 }]);
	});

	test('closing the socket rejects every pending call', async () => {
		const { socket, isClosed } = createFakeSocket();
		const connection = createCdpConnection(socket);

		const pending = connection.send('Browser.getVersion');
		connection.close();

		await expect(pending).rejects.toThrow(/closed/);
		expect(isClosed()).toBe(true);
	});
});

describe('cdp session routing (flatten)', () => {
	test('two sessions interleave calls on one socket with globally unique ids', async () => {
		const { socket, sent, receive } = createFakeSocket();
		const connection = createCdpConnection(socket);
		const sessionA = connection.session('session-a');
		const sessionB = connection.session('session-b');

		const fromA = sessionA.send('Runtime.evaluate', { expression: 'a' });
		const fromB = sessionB.send('Runtime.evaluate', { expression: 'b' });
		const fromRoot = connection.send('Target.getTargets');

		expect(sent).toHaveLength(3);
		expect(sent[0]!.sessionId).toBe('session-a');
		expect(sent[1]!.sessionId).toBe('session-b');
		expect(sent[2]!.sessionId).toBeUndefined();
		// One global monotonic id sequence keeps ids unique across sessions.
		expect(new Set(sent.map((message) => message.id)).size).toBe(3);

		// Responses arrive out of order; each resolves its own session's call.
		receive({ id: sent[1]!.id, sessionId: 'session-b', result: { result: { value: 'b!' } } });
		receive({ id: sent[0]!.id, sessionId: 'session-a', result: { result: { value: 'a!' } } });
		receive({ id: sent[2]!.id, result: { targetInfos: [] } });

		expect(await fromA).toEqual({ result: { value: 'a!' } });
		expect(await fromB).toEqual({ result: { value: 'b!' } });
		expect(await fromRoot).toEqual({ targetInfos: [] });
	});

	test('events dispatch by sessionId and method, never across sessions', () => {
		const { socket, receive } = createFakeSocket();
		const connection = createCdpConnection(socket);
		const sessionA = connection.session('session-a');
		const sessionB = connection.session('session-b');

		const seenByA: unknown[] = [];
		const seenByB: unknown[] = [];
		const seenByRoot: unknown[] = [];
		sessionA.on('Page.loadEventFired', (params) => seenByA.push(params));
		sessionB.on('Page.loadEventFired', (params) => seenByB.push(params));
		connection.on('Target.targetCreated', (params) => seenByRoot.push(params));

		receive({
			method: 'Page.loadEventFired',
			sessionId: 'session-a',
			params: { timestamp: 1 },
		});
		receive({
			method: 'Page.loadEventFired',
			sessionId: 'session-b',
			params: { timestamp: 2 },
		});
		receive({ method: 'Target.targetCreated', params: { targetInfo: { type: 'page' } } });
		// A session-tagged event must not leak to root listeners of the method.
		receive({
			method: 'Target.targetCreated',
			sessionId: 'session-a',
			params: { stray: true },
		});

		expect(seenByA).toEqual([{ timestamp: 1 }]);
		expect(seenByB).toEqual([{ timestamp: 2 }]);
		expect(seenByRoot).toEqual([{ targetInfo: { type: 'page' } }]);
	});

	test('socket close rejects pending calls in every session and the root', async () => {
		const { socket } = createFakeSocket();
		const connection = createCdpConnection(socket);
		const sessionA = connection.session('session-a');
		const sessionB = connection.session('session-b');

		const fromA = sessionA.send('Page.enable');
		const fromB = sessionB.send('Page.enable');
		const fromRoot = connection.send('Browser.getVersion');
		socket.close();

		await expect(fromA).rejects.toThrow(/closed/);
		await expect(fromB).rejects.toThrow(/closed/);
		await expect(fromRoot).rejects.toThrow(/closed/);
	});

	test('closing a session rejects only its calls and never the shared socket', async () => {
		const { socket, sent, receive, isClosed } = createFakeSocket();
		const connection = createCdpConnection(socket);
		const sessionA = connection.session('session-a');
		const sessionB = connection.session('session-b');
		const eventsAfterClose: unknown[] = [];
		sessionA.on('Page.loadEventFired', (params) => eventsAfterClose.push(params));

		const fromA = sessionA.send('Page.enable');
		const fromB = sessionB.send('Page.enable');
		sessionA.close();

		await expect(fromA).rejects.toThrow(/closed/);
		// The shared socket carries every other session: it must stay open.
		expect(isClosed()).toBe(false);

		// The sibling session and the root connection stay fully usable.
		receive({ id: sent[1]!.id, sessionId: 'session-b', result: { ok: true } });
		await expect(fromB).resolves.toEqual({ ok: true });
		const fromRoot = connection.send('Target.getTargets');
		receive({ id: sent[2]!.id, result: { targetInfos: [] } });
		await expect(fromRoot).resolves.toEqual({ targetInfos: [] });

		// The closed session refuses new sends and drops its event listeners.
		await expect(sessionA.send('Page.enable')).rejects.toThrow(/closed/);
		receive({
			method: 'Page.loadEventFired',
			sessionId: 'session-a',
			params: { timestamp: 3 },
		});
		expect(eventsAfterClose).toEqual([]);
	});
});

describe('console argument stringification', () => {
	test('primitive values use the value itself', () => {
		expect(consoleArgumentText({ type: 'string', value: 'intentional console noise' })).toBe(
			'intentional console noise',
		);
		expect(consoleArgumentText({ type: 'number', value: 42 })).toBe('42');
		expect(consoleArgumentText({ type: 'boolean', value: false })).toBe('false');
		expect(consoleArgumentText({ type: 'object', subtype: 'null', value: null })).toBe('null');
	});

	test('unserializable and missing values degrade readably', () => {
		expect(consoleArgumentText({ type: 'number', unserializableValue: 'NaN' })).toBe('NaN');
		expect(consoleArgumentText({ type: 'undefined' })).toBe('undefined');
	});

	test('objects fall back to the remote object description', () => {
		expect(
			consoleArgumentText({ type: 'object', value: { a: 1 }, description: 'Object' }),
		).toBe('{"a":1}');
		expect(consoleArgumentText({ type: 'function', description: 'function noop() {}' })).toBe(
			'function noop() {}',
		);
	});
});

/**
 * Runs a built wait expression in this runtime the way Runtime.evaluate
 * would in the page: compile the source, get back its promise.
 */
function runWaitExpression(expression: string): Promise<unknown> {
	return new Function(`return (${expression});`)() as Promise<unknown>;
}

/** The in-page deadline the builder embedded, recovered from the source. */
function embeddedBudgetMs(expression: string): number {
	const match = /Date\.now\(\) \+ (\d+)/.exec(expression);
	expect(match, 'embedded deadline').not.toBeNull();
	return Number(match![1]);
}

describe('in-page wait expression', () => {
	test('resolves the predicate value once it turns truthy', async () => {
		const state = { ready: false };
		(globalThis as Record<string, unknown>).__witnessWaitTestState = state;
		try {
			const expression = buildInPageWaitExpression(
				'(globalThis.__witnessWaitTestState.ready ? { found: true } : null)',
				5_000,
			);
			const pendingWait = runWaitExpression(expression);
			setTimeout(() => {
				state.ready = true;
			}, 20);
			await expect(pendingWait).resolves.toEqual({ found: true });
		} finally {
			delete (globalThis as Record<string, unknown>).__witnessWaitTestState;
		}
	});

	test('resolves the timeout sentinel when the predicate never turns truthy', async () => {
		const expression = buildInPageWaitExpression('false', 30);
		await expect(runWaitExpression(expression)).resolves.toBe(WAIT_TIMED_OUT_SENTINEL);
	});

	test('a throwing predicate counts as not-ready instead of failing the wait', async () => {
		const expression = buildInPageWaitExpression('(undefined).never', 30);
		await expect(runWaitExpression(expression)).resolves.toBe(WAIT_TIMED_OUT_SENTINEL);
	});

	test('the wrapper leaks none of its helpers into globals', async () => {
		const expression = buildInPageWaitExpression('true', 1_000);
		await expect(runWaitExpression(expression)).resolves.toBe(true);
		const helperNames = [
			'deadline',
			'settled',
			'settle',
			'check',
			'scheduleNextCheck',
			'evaluatePredicate',
			'runOnce',
		];
		for (const helperName of helperNames) {
			expect(helperName in globalThis, `global '${helperName}'`).toBe(false);
		}
	});
});

describe('in-page predicate wait orchestration', () => {
	test('resolves with the value the page resolves, in one evaluate call', async () => {
		const evaluated: string[] = [];
		const outcome = await waitForInPagePredicate({
			predicateExpression: 'document.title === "ready"',
			timeoutMs: 1_000,
			describeTimeout: () => 'wait timed out',
			evaluateExpression: (expression) => {
				evaluated.push(expression);
				return Promise.resolve({ x: 4, y: 8 });
			},
		});
		expect(outcome).toEqual({ x: 4, y: 8 });
		expect(evaluated).toHaveLength(1);
		expect(evaluated[0]).toContain('document.title === "ready"');
	});

	test('throws the timeout description when the page resolves the sentinel', async () => {
		await expect(
			waitForInPagePredicate({
				predicateExpression: 'false',
				timeoutMs: 1_000,
				describeTimeout: () => 'waitForExpression timed out after 1000ms.',
				evaluateExpression: () => Promise.resolve(WAIT_TIMED_OUT_SENTINEL),
			}),
		).rejects.toThrow('waitForExpression timed out after 1000ms.');
	});

	test('a navigation mid-wait retries on the new document with the remaining budget', async () => {
		// Pins the chosen navigation semantic: the in-page promise dies with
		// its execution context, and the wait retries against the new
		// document using only the time budget that remains.
		const evaluated: string[] = [];
		const outcome = await waitForInPagePredicate({
			predicateExpression: '!!(document.querySelector("#ready"))',
			timeoutMs: 1_000,
			describeTimeout: () => 'wait timed out',
			contextRetryPauseMs: 5,
			evaluateExpression: (expression) => {
				evaluated.push(expression);
				if (evaluated.length === 1) {
					return new Promise((_, reject) => {
						setTimeout(() => reject(new Error('Execution context was destroyed.')), 40);
					});
				}
				return Promise.resolve(true);
			},
		});
		expect(outcome).toBe(true);
		expect(evaluated).toHaveLength(2);
		expect(embeddedBudgetMs(evaluated[1]!)).toBeLessThan(embeddedBudgetMs(evaluated[0]!));
	});

	test('a context-destroyed signal mid-wait abandons the hung evaluate and retries', async () => {
		// Real Chrome behavior: when navigation destroys the context, the
		// awaited in-page promise is collected and the evaluate call never
		// answers — the retry must come from the context-destroyed event.
		let signalContextGone: (() => void) | undefined;
		const evaluated: string[] = [];
		const outcome = await waitForInPagePredicate({
			predicateExpression: 'true',
			timeoutMs: 2_000,
			describeTimeout: () => 'wait timed out',
			contextRetryPauseMs: 5,
			onExecutionContextGone: (listener) => {
				signalContextGone = listener;
				return () => undefined;
			},
			evaluateExpression: (expression) => {
				evaluated.push(expression);
				if (evaluated.length === 1) {
					setTimeout(() => signalContextGone?.(), 20);
					return new Promise<unknown>(() => undefined);
				}
				return Promise.resolve(true);
			},
		});
		expect(outcome).toBe(true);
		expect(evaluated).toHaveLength(2);
		expect(embeddedBudgetMs(evaluated[1]!)).toBeLessThan(embeddedBudgetMs(evaluated[0]!));
	});

	test('repeated context destruction exhausts the budget and throws the timeout', async () => {
		let evaluateCalls = 0;
		await expect(
			waitForInPagePredicate({
				predicateExpression: 'true',
				timeoutMs: 60,
				describeTimeout: () => 'wait timed out',
				contextRetryPauseMs: 10,
				evaluateExpression: () => {
					evaluateCalls++;
					return Promise.reject(new Error('Execution context was destroyed.'));
				},
			}),
		).rejects.toThrow('wait timed out');
		expect(evaluateCalls).toBeGreaterThanOrEqual(2);
	});

	test('a hung page is bounded by the host-side backstop', async () => {
		await expect(
			waitForInPagePredicate({
				predicateExpression: 'true',
				timeoutMs: 40,
				hostBackstopSlackMs: 20,
				describeTimeout: () => "click('#counter') timed out",
				evaluateExpression: () => new Promise<unknown>(() => undefined),
			}),
		).rejects.toThrow("click('#counter') timed out");
	});
});

describe('page content composition', () => {
	test('preserves the doctype above the document element', () => {
		expect(
			composePageContent({ doctype: '<!DOCTYPE html>', html: '<html><body></body></html>' }),
		).toBe('<!DOCTYPE html>\n<html><body></body></html>');
	});

	test('a document without a doctype serializes bare', () => {
		expect(composePageContent({ doctype: null, html: '<html></html>' })).toBe('<html></html>');
	});
});

/**
 * Auto-responding CdpSocket: answers every command on a microtask via the
 * given responder, so adapter code awaiting CDP replies runs to completion.
 */
function createAutoRespondingSocket(respond: (message: SentMessage) => Record<string, unknown>) {
	const sent: SentMessage[] = [];
	const messageListeners: Array<(data: string) => void> = [];
	const closeListeners: Array<() => void> = [];
	let closed = false;
	const socket: CdpSocket = {
		send: (data) => {
			const message = JSON.parse(data) as SentMessage;
			sent.push(message);
			queueMicrotask(() => {
				const frame = JSON.stringify({ id: message.id, result: respond(message) });
				for (const listener of messageListeners) {
					listener(frame);
				}
			});
		},
		close: () => {
			closed = true;
		},
		onMessage: (listener) => {
			messageListeners.push(listener);
		},
		onClose: (listener) => {
			closeListeners.push(listener);
		},
	};
	const loseConnection = (): void => {
		for (const listener of closeListeners) {
			listener();
		}
	};
	return { socket, sent, loseConnection, isClosed: () => closed };
}

function createFakeEndpoint(name = 'fake') {
	let shutdownCalls = 0;
	const endpoint: LaunchedBrowserEndpoint = {
		webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/browser/${name}`,
		writeBinaryFile: () => Promise.resolve(),
		shutdown: () => {
			shutdownCalls++;
			return Promise.resolve();
		},
	};
	return { endpoint, shutdownCount: () => shutdownCalls };
}

/**
 * One browser-level fake socket wired into connectCdpBrowser. Pages ride it
 * as flattened sessions (Target.attachToTarget flatten: true), so the
 * responder mints sessionIds and every frame — page traffic included —
 * arrives on this single socket.
 */
function createBrowserConnectionHarness() {
	let contextCounter = 0;
	let targetCounter = 0;
	let sessionCounter = 0;
	let openedSockets = 0;
	const browserSocket = createAutoRespondingSocket((message) => {
		if (message.method === 'Target.createBrowserContext') {
			contextCounter++;
			return { browserContextId: `context-${contextCounter}` };
		}
		if (message.method === 'Target.createTarget') {
			targetCounter++;
			return { targetId: `target-${targetCounter}` };
		}
		if (message.method === 'Target.attachToTarget') {
			sessionCounter++;
			return { sessionId: `session-${sessionCounter}` };
		}
		return {};
	});
	const openSocket = (): Promise<CdpSocket> => {
		openedSockets++;
		return Promise.resolve(browserSocket.socket);
	};
	return { browserSocket, openSocket, openedSocketCount: () => openedSockets };
}

describe('cdp browser connection (context = session)', () => {
	test('each context session creates and disposes its own browser context', async () => {
		const { browserSocket, openSocket } = createBrowserConnectionHarness();
		const { endpoint, shutdownCount } = createFakeEndpoint();
		const connection = await connectCdpBrowser(endpoint, { openSocket });

		const first = await connection.createContextSession();
		await connection.createContextSession();
		const contextCreations = browserSocket.sent.filter(
			(message) => message.method === 'Target.createBrowserContext',
		);
		expect(contextCreations).toHaveLength(2);

		await first.close();
		const contextDisposals = browserSocket.sent.filter(
			(message) => message.method === 'Target.disposeBrowserContext',
		);
		expect(contextDisposals).toHaveLength(1);
		expect(contextDisposals[0]!.params).toEqual({ browserContextId: 'context-1' });

		// Closing a session never closes the shared browser or its process.
		expect(browserSocket.sent.map((message) => message.method)).not.toContain('Browser.close');
		expect(shutdownCount()).toBe(0);
	});

	test('newPage creates its target inside the session browser context', async () => {
		const { browserSocket, openSocket } = createBrowserConnectionHarness();
		const { endpoint } = createFakeEndpoint();
		const connection = await connectCdpBrowser(endpoint, { openSocket });

		const session = await connection.createContextSession();
		await session.newPage();

		const targetCreation = browserSocket.sent.find(
			(message) => message.method === 'Target.createTarget',
		);
		expect(targetCreation?.params).toMatchObject({
			url: 'about:blank',
			browserContextId: 'context-1',
		});
	});

	test('onConnectionLost fires when the browser socket closes', async () => {
		const { browserSocket, openSocket } = createBrowserConnectionHarness();
		const { endpoint } = createFakeEndpoint();
		let connectionLost = false;
		await connectCdpBrowser(endpoint, {
			openSocket,
			onConnectionLost: () => {
				connectionLost = true;
			},
		});

		browserSocket.loseConnection();
		expect(connectionLost).toBe(true);
	});

	test('newPage attaches as a flattened session on the one shared socket', async () => {
		const { browserSocket, openSocket, openedSocketCount } = createBrowserConnectionHarness();
		const { endpoint } = createFakeEndpoint();
		const connection = await connectCdpBrowser(endpoint, { openSocket });

		const session = await connection.createContextSession();
		await session.newPage();
		await session.newPage();

		const attachments = browserSocket.sent.filter(
			(message) => message.method === 'Target.attachToTarget',
		);
		expect(attachments).toHaveLength(2);
		expect(attachments[0]!.params).toEqual({ targetId: 'target-1', flatten: true });
		expect(attachments[1]!.params).toEqual({ targetId: 'target-2', flatten: true });

		// Page domain enables ride the shared socket tagged by their session.
		const pageEnables = browserSocket.sent.filter(
			(message) => message.method === 'Page.enable',
		);
		expect(pageEnables.map((message) => message.sessionId)).toEqual(['session-1', 'session-2']);

		// Exactly one WebSocket per browser process, never one per page.
		expect(openedSocketCount()).toBe(1);
	});

	test('page close sends Target.closeTarget and never closes the shared socket', async () => {
		const { browserSocket, openSocket } = createBrowserConnectionHarness();
		const { endpoint, shutdownCount } = createFakeEndpoint();
		const connection = await connectCdpBrowser(endpoint, { openSocket });

		const session = await connection.createContextSession();
		const page = await session.newPage();
		await page.close();

		const targetCloses = browserSocket.sent.filter(
			(message) => message.method === 'Target.closeTarget',
		);
		expect(targetCloses).toHaveLength(1);
		expect(targetCloses[0]!.params).toEqual({ targetId: 'target-1' });

		// Closing a page detaches its session locally; the shared socket and
		// the pooled browser process stay alive for every other session.
		expect(browserSocket.isClosed()).toBe(false);
		expect(shutdownCount()).toBe(0);
	});
});

/**
 * Interaction-shaped harness: auto-responds to the page setup and actionability
 * probe, but withholds every Input.* dispatch response (mouse, key, insertText).
 * Seeing a later frame on the wire while an earlier response is withheld proves
 * the driver pipelines the sequence instead of paying a round trip per frame.
 */
function createStalledDispatchHarness(options?: { probeValue?: unknown }) {
	const probeValue = options?.probeValue === undefined ? { x: 8, y: 9 } : options.probeValue;
	const sent: SentMessage[] = [];
	const stalledDispatches: SentMessage[] = [];
	const messageListeners: Array<(data: string) => void> = [];
	const sendWaiters: Array<{ matches(message: SentMessage): boolean; notify(): void }> = [];
	const deliver = (frame: Record<string, unknown>): void => {
		const text = JSON.stringify(frame);
		for (const listener of messageListeners) {
			listener(text);
		}
	};
	const respond = (message: SentMessage): Record<string, unknown> => {
		if (message.method === 'Target.createBrowserContext') {
			return { browserContextId: 'context-1' };
		}
		if (message.method === 'Target.createTarget') {
			return { targetId: 'target-1' };
		}
		if (message.method === 'Target.attachToTarget') {
			return { sessionId: 'session-1' };
		}
		if (message.method === 'Runtime.evaluate') {
			// The actionability/focus probe resolves immediately with probeValue.
			return { result: { value: probeValue } };
		}
		return {};
	};
	const STALLED_METHODS = new Set([
		'Input.dispatchMouseEvent',
		'Input.dispatchKeyEvent',
		'Input.insertText',
	]);
	const socket: CdpSocket = {
		send: (data) => {
			const message = JSON.parse(data) as SentMessage;
			sent.push(message);
			for (let index = sendWaiters.length - 1; index >= 0; index--) {
				if (sendWaiters[index]!.matches(message)) {
					sendWaiters[index]!.notify();
					sendWaiters.splice(index, 1);
				}
			}
			if (message.method !== undefined && STALLED_METHODS.has(message.method)) {
				stalledDispatches.push(message);
				return;
			}
			queueMicrotask(() => deliver({ id: message.id, result: respond(message) }));
		},
		close: () => undefined,
		onMessage: (listener) => {
			messageListeners.push(listener);
		},
		onClose: () => undefined,
	};
	const nextSend = (matches: (message: SentMessage) => boolean): Promise<void> => {
		if (sent.some(matches)) {
			return Promise.resolve();
		}
		return new Promise((notify) => sendWaiters.push({ matches, notify }));
	};
	const releaseStalledDispatches = (): void => {
		for (const dispatch of stalledDispatches.splice(0)) {
			deliver({ id: dispatch.id, result: {} });
		}
	};
	const deliverPageEvent = (method: string, params: Record<string, unknown>): void => {
		deliver({ sessionId: 'session-1', method, params });
	};
	return {
		socket,
		sent,
		stalledDispatches,
		nextSend,
		releaseStalledDispatches,
		deliverPageEvent,
	};
}

describe('page activity reporting', () => {
	test('request starts and finishes carry the browser wall-clock time, not arrival time', async () => {
		const harness = createStalledDispatchHarness();
		const page = await openHarnessPage(harness);
		const activity: BrowserRequestActivity[] = [];
		page.onRequestActivity((entry) => activity.push(entry));

		harness.deliverPageEvent('Network.requestWillBeSent', {
			requestId: 'r1',
			type: 'EventSource',
			request: { url: 'http://app.test/api/events', method: 'GET' },
			timestamp: 100,
			wallTime: 1_700_000_000,
		});
		harness.deliverPageEvent('Network.loadingFinished', { requestId: 'r1', timestamp: 100.25 });

		expect(activity).toEqual([
			{
				phase: 'started',
				requestId: 'r1',
				url: 'http://app.test/api/events',
				method: 'GET',
				resourceType: 'EventSource',
				at: 1_700_000_000_000,
			},
			expect.objectContaining({ phase: 'finished', requestId: 'r1', at: 1_700_000_000_250 }),
		]);
	});

	test("a websocket reports its URL and subprotocol, which marks Vite's HMR socket", async () => {
		const harness = createStalledDispatchHarness();
		const page = await openHarnessPage(harness);
		const activity: BrowserRequestActivity[] = [];
		page.onRequestActivity((entry) => activity.push(entry));

		harness.deliverPageEvent('Network.webSocketCreated', {
			requestId: 'ws1',
			url: 'ws://app.test/?token=abc',
		});
		harness.deliverPageEvent('Network.webSocketWillSendHandshakeRequest', {
			requestId: 'ws1',
			timestamp: 5,
			wallTime: 1_700_000_000,
			request: { headers: { 'Sec-WebSocket-Protocol': 'vite-hmr' } },
		});
		harness.deliverPageEvent('Network.webSocketClosed', { requestId: 'ws1', timestamp: 6 });

		expect(activity).toEqual([
			expect.objectContaining({
				phase: 'started',
				url: 'ws://app.test/?token=abc',
				resourceType: 'WebSocket',
				protocol: 'vite-hmr',
			}),
			expect.objectContaining({ phase: 'finished', requestId: 'ws1', at: 1_700_000_001_000 }),
		]);
	});

	test('navigations say whether a new document loaded or the URL changed in place', async () => {
		const harness = createStalledDispatchHarness();
		const page = await openHarnessPage(harness);
		const navigations: Array<[string, string]> = [];
		page.onNavigated((url, kind) => navigations.push([url, kind]));

		harness.deliverPageEvent('Page.frameNavigated', { frame: { url: 'http://app.test/' } });
		harness.deliverPageEvent('Page.navigatedWithinDocument', {
			frameId: 'target-1',
			url: 'http://app.test/#step-2',
		});

		expect(navigations).toEqual([
			['http://app.test/', 'document'],
			['http://app.test/#step-2', 'same-document'],
		]);
	});

	test('an input verb reports when its dispatch started, after the probe resolved', async () => {
		const harness = createStalledDispatchHarness();
		const page = await openHarnessPage(harness);

		const before = Date.now();
		const clickDone = page.click('#counter', 1000);
		await harness.nextSend((message) => message.method === 'Input.dispatchMouseEvent');
		harness.releaseStalledDispatches();
		await new Promise((resolve) => setTimeout(resolve, 0));
		harness.releaseStalledDispatches();
		const { dispatchedAt } = await clickDone;

		expect(dispatchedAt).toBeGreaterThanOrEqual(before);
		expect(dispatchedAt).toBeLessThanOrEqual(Date.now());
	});
});

describe('click input pipelining', () => {
	test('release is sent without awaiting the press round trip', async () => {
		const harness = createStalledDispatchHarness();
		const { endpoint } = createFakeEndpoint();
		const connection = await connectCdpBrowser(endpoint, {
			openSocket: () => Promise.resolve(harness.socket),
		});
		const session = await connection.createContextSession();
		const page = await session.newPage();

		const clickDone = page.click('#counter', 1000);
		await harness.nextSend(
			(message) =>
				message.method === 'Input.dispatchMouseEvent' &&
				message.params?.type === 'mousePressed',
		);
		// One macrotask turn drains every microtask the driver could use; the
		// press response stays withheld the whole time, so a release frame can
		// only appear here if the driver never awaited the press round trip.
		await new Promise((resolve) => setTimeout(resolve, 0));

		const dispatchedTypes = harness.stalledDispatches.map((message) => message.params?.type);
		expect(dispatchedTypes).toEqual(['mousePressed', 'mouseReleased']);

		harness.releaseStalledDispatches();
		await clickDone;
	});
});

async function openHarnessPage(harness: ReturnType<typeof createStalledDispatchHarness>) {
	const { endpoint } = createFakeEndpoint();
	const connection = await connectCdpBrowser(endpoint, {
		openSocket: () => Promise.resolve(harness.socket),
	});
	const session = await connection.createContextSession();
	return session.newPage();
}

describe('type input pipelining', () => {
	test('per-character key events are pipelined without per-frame round trips', async () => {
		const harness = createStalledDispatchHarness({
			probeValue: { focused: true, password: false },
		});
		const page = await openHarnessPage(harness);

		const typeDone = page.type('#field', 'hi', { clear: false, keyEvents: true }, 1000);
		await harness.nextSend(
			(message) =>
				message.method === 'Input.dispatchKeyEvent' && message.params?.type === 'keyDown',
		);
		// Every key response is withheld, so all four frames on the wire proves
		// the driver never awaited a round trip between characters.
		await new Promise((resolve) => setTimeout(resolve, 0));

		const frames = harness.stalledDispatches.map((message) => [
			message.params?.type,
			message.params?.text,
		]);
		expect(frames).toEqual([
			['keyDown', 'h'],
			['keyUp', undefined],
			['keyDown', 'i'],
			['keyUp', undefined],
		]);

		harness.releaseStalledDispatches();
		await typeDone;
	});

	test('keyEvents: false sends exactly one Input.insertText', async () => {
		const harness = createStalledDispatchHarness({
			probeValue: { focused: true, password: false },
		});
		const page = await openHarnessPage(harness);

		const typeDone = page.type(
			'#field',
			'secret phrase',
			{ clear: false, keyEvents: false },
			1000,
		);
		await harness.nextSend((message) => message.method === 'Input.insertText');
		await new Promise((resolve) => setTimeout(resolve, 0));

		const inputFrames = harness.stalledDispatches.filter((message) =>
			message.method?.startsWith('Input.'),
		);
		expect(inputFrames).toHaveLength(1);
		expect(inputFrames[0]!.method).toBe('Input.insertText');
		expect(inputFrames[0]!.params?.text).toBe('secret phrase');

		harness.releaseStalledDispatches();
		await typeDone;
	});

	test('the probe focuses the element in-page before any key dispatch', async () => {
		const harness = createStalledDispatchHarness({
			probeValue: { focused: true, password: false },
		});
		const page = await openHarnessPage(harness);

		const typeDone = page.type('#field', 'a', { clear: false, keyEvents: true }, 1000);
		await harness.nextSend((message) => message.method === 'Input.dispatchKeyEvent');

		const probes = harness.sent.filter((message) => message.method === 'Runtime.evaluate');
		expect(
			probes.some((message) => String(message.params?.expression ?? '').includes('.focus()')),
		).toBe(true);

		harness.releaseStalledDispatches();
		await typeDone;
	});
});

describe('hover dispatch', () => {
	test('hover sends exactly one mouseMoved with no buttons', async () => {
		const harness = createStalledDispatchHarness();
		const page = await openHarnessPage(harness);

		const hoverDone = page.hover('#target', 0, 1000);
		await harness.nextSend((message) => message.method === 'Input.dispatchMouseEvent');
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(harness.stalledDispatches).toHaveLength(1);
		const frame = harness.stalledDispatches[0]!;
		expect(frame.params?.type).toBe('mouseMoved');
		expect(frame.params?.button).toBe('none');
		expect(frame.params?.buttons).toBe(0);
		expect(frame.params?.x).toBe(8);
		expect(frame.params?.y).toBe(9);

		harness.releaseStalledDispatches();
		await hoverDone;
	});
});

describe('press dispatch', () => {
	test('Enter uses rawKeyDown with its virtual key code and no text', async () => {
		const harness = createStalledDispatchHarness({
			probeValue: { focused: true, password: false },
		});
		const page = await openHarnessPage(harness);

		const pressDone = page.press('#field', 'Enter', 0, 1000);
		await harness.nextSend((message) => message.method === 'Input.dispatchKeyEvent');
		await new Promise((resolve) => setTimeout(resolve, 0));

		const frames = harness.stalledDispatches;
		expect(frames).toHaveLength(2);
		expect(frames[0]!.params?.type).toBe('rawKeyDown');
		expect(frames[0]!.params?.windowsVirtualKeyCode).toBe(13);
		expect(frames[0]!.params?.text).toBeUndefined();
		expect(frames[1]!.params?.type).toBe('keyUp');

		harness.releaseStalledDispatches();
		await pressDone;
	});

	test('a Meta chord carries modifier mask 4 and never inserts text', async () => {
		const harness = createStalledDispatchHarness({
			probeValue: { focused: true, password: false },
		});
		const page = await openHarnessPage(harness);

		// Meta bitmask is 4. Sending text alongside a Meta/Ctrl chord makes
		// Chrome both insert the character and fire the shortcut.
		const pressDone = page.press('#field', 'a', 4, 1000);
		await harness.nextSend((message) => message.method === 'Input.dispatchKeyEvent');
		await new Promise((resolve) => setTimeout(resolve, 0));

		const frames = harness.stalledDispatches.map((message) => ({
			type: message.params?.type,
			key: message.params?.key,
			modifiers: message.params?.modifiers,
			text: message.params?.text,
		}));
		expect(frames).toEqual([
			{ type: 'rawKeyDown', key: 'Meta', modifiers: 4, text: undefined },
			{ type: 'rawKeyDown', key: 'a', modifiers: 4, text: undefined },
			{ type: 'keyUp', key: 'a', modifiers: 4, text: undefined },
			{ type: 'keyUp', key: 'Meta', modifiers: 0, text: undefined },
		]);

		harness.releaseStalledDispatches();
		await pressDone;
	});

	test('an unknown key name is rejected with the supported names', async () => {
		const harness = createStalledDispatchHarness({
			probeValue: { focused: true, password: false },
		});
		const page = await openHarnessPage(harness);

		await expect(page.press('#field', 'NoSuchKey', 0, 1000)).rejects.toThrow(
			/unknown key 'NoSuchKey'.*Enter/i,
		);
	});
});

describe('drag dispatch', () => {
	test('press, interpolated moves, and release are pipelined as one sequence', async () => {
		const harness = createStalledDispatchHarness();
		const page = await openHarnessPage(harness);

		// Probe resolves the source at (8, 9); drag to fixed coordinates with 4
		// interpolated steps. Libraries need movement past a drag threshold, so
		// a press/release pair with no intermediate moves silently does nothing.
		const dragDone = page.drag('#source', { x: 108, y: 209 }, 4, 1000);
		await harness.nextSend(
			(message) =>
				message.method === 'Input.dispatchMouseEvent' &&
				message.params?.type === 'mouseReleased',
		);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const frames = harness.stalledDispatches.map((message) => ({
			type: message.params?.type,
			buttons: message.params?.buttons,
			x: message.params?.x,
			y: message.params?.y,
		}));
		expect(frames[0]).toMatchObject({ type: 'mouseMoved', buttons: 0, x: 8, y: 9 });
		expect(frames[1]).toMatchObject({ type: 'mousePressed', x: 8, y: 9 });
		const moves = frames.slice(2, -1);
		expect(moves).toHaveLength(4);
		expect(moves.every((frame) => frame.type === 'mouseMoved' && frame.buttons === 1)).toBe(
			true,
		);
		// The final interpolated move and the release both land on the target.
		expect(moves.at(-1)).toMatchObject({ x: 108, y: 209 });
		expect(frames.at(-1)).toMatchObject({ type: 'mouseReleased', x: 108, y: 209 });

		harness.releaseStalledDispatches();
		await dragDone;
	});
});

describe('scroll dispatch', () => {
	test('scroll sends one mouseWheel frame with DOM-sign deltas', async () => {
		const harness = createStalledDispatchHarness();
		const page = await openHarnessPage(harness);

		const scrollDone = page.scroll('#scroller', 0, 120, false, 1000);
		await harness.nextSend(
			(message) =>
				message.method === 'Input.dispatchMouseEvent' &&
				message.params?.type === 'mouseWheel',
		);

		const wheelFrames = harness.stalledDispatches.filter(
			(message) => message.params?.type === 'mouseWheel',
		);
		expect(wheelFrames).toHaveLength(1);
		// DOM wheel sign: positive deltaY scrolls down.
		expect(wheelFrames[0]!.params).toMatchObject({ deltaX: 0, deltaY: 120, x: 8, y: 9 });

		harness.releaseStalledDispatches();
		await scrollDone;
	});

	test('gesture scroll inverts the sign for synthesizeScrollGesture', async () => {
		const harness = createStalledDispatchHarness();
		const page = await openHarnessPage(harness);

		// Per the CDP spec, synthesizeScrollGesture distances are positive to
		// scroll UP — the opposite of wheel deltas. The driver normalizes so
		// boxes only ever see wheel semantics.
		await page.scroll('#scroller', 0, 120, true, 1000);

		const gesture = harness.sent.find(
			(message) => message.method === 'Input.synthesizeScrollGesture',
		);
		expect(gesture).toBeDefined();
		expect(gesture!.params).toMatchObject({ xDistance: 0, yDistance: -120 });
	});
});

type FakeBrowserProcess = {
	endpoint: LaunchedBrowserEndpoint;
	headless: boolean;
	shutdownCount(): number;
	/** Simulates the browser-level socket closing (crash / external kill). */
	loseConnection(): void;
	contextsCreated: number;
	contextsDisposed: number;
};

/**
 * Fake endpoint + connection factories for the pool: every spawned process is
 * recorded so tests can count spawns, shutdowns, and context lifecycles.
 * `contextFailuresPerProcess[i]` makes process i reject that many
 * createContextSession calls (Infinity = always), modeling a live-looking
 * process that cannot mint a context.
 */
function createPoolHarness(options: { contextFailuresPerProcess?: number[] } = {}) {
	const processes: FakeBrowserProcess[] = [];
	const launchEndpoint = (launchOptions: {
		headless: boolean;
	}): Promise<LaunchedBrowserEndpoint> => {
		const index = processes.length;
		let shutdownCalls = 0;
		const record: FakeBrowserProcess = {
			endpoint: {
				webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/browser/${index}`,
				writeBinaryFile: () => Promise.resolve(),
				shutdown: () => {
					shutdownCalls++;
					return Promise.resolve();
				},
			},
			headless: launchOptions.headless,
			shutdownCount: () => shutdownCalls,
			loseConnection: () => undefined,
			contextsCreated: 0,
			contextsDisposed: 0,
		};
		processes.push(record);
		return Promise.resolve(record.endpoint);
	};
	const connectBrowser = (
		endpoint: LaunchedBrowserEndpoint,
		connectOptions: { onConnectionLost(): void },
	): Promise<CdpBrowserConnection> => {
		const record = processes.find((process) => process.endpoint === endpoint)!;
		record.loseConnection = connectOptions.onConnectionLost;
		let remainingFailures = options.contextFailuresPerProcess?.[processes.indexOf(record)] ?? 0;
		return Promise.resolve({
			createContextSession: (): Promise<WitnessBrowserSession> => {
				if (remainingFailures > 0) {
					remainingFailures--;
					return Promise.reject(new Error('Target.createBrowserContext failed'));
				}
				record.contextsCreated++;
				return Promise.resolve({
					newPage: () => Promise.reject(new Error('newPage unused in pool tests')),
					close: () => {
						record.contextsDisposed++;
						return Promise.resolve();
					},
				});
			},
			close: () => undefined,
		});
	};
	return { processes, hooks: { launchEndpoint, connectBrowser } };
}

describe('host browser pool', () => {
	test('two sequential launches share one browser process with separate contexts', async () => {
		const { processes, hooks } = createPoolHarness();
		const browser = createHostBrowser(hooks);

		const first = await browser.launch({ headless: true });
		await first.close();
		const second = await browser.launch({ headless: true });
		await second.close();

		expect(processes).toHaveLength(1);
		expect(processes[0]!.contextsCreated).toBe(2);
		expect(processes[0]!.contextsDisposed).toBe(2);
		// session.close() disposes the context; the pooled process stays alive.
		expect(processes[0]!.shutdownCount()).toBe(0);
	});

	test('headed and headless launches pool separate processes', async () => {
		const { processes, hooks } = createPoolHarness();
		const browser = createHostBrowser(hooks);

		await browser.launch({ headless: true });
		await browser.launch({ headless: false });
		await browser.launch({ headless: true });

		expect(processes).toHaveLength(2);
		expect(processes.map((process) => process.headless)).toEqual([true, false]);
	});

	test('a lost browser connection evicts the entry and the next launch respawns', async () => {
		const { processes, hooks } = createPoolHarness();
		const browser = createHostBrowser(hooks);

		await browser.launch({ headless: true });
		processes[0]!.loseConnection();
		const session = await browser.launch({ headless: true });

		expect(processes).toHaveLength(2);
		// The dead process was shut down (memoized kill + profile removal).
		expect(processes[0]!.shutdownCount()).toBe(1);
		expect(processes[1]!.contextsCreated).toBe(1);
		await session.close();
	});

	test('a context failure on a live-looking process retries exactly once on a fresh one', async () => {
		const { processes, hooks } = createPoolHarness({
			contextFailuresPerProcess: [Number.POSITIVE_INFINITY, 0],
		});
		const browser = createHostBrowser(hooks);

		const session = await browser.launch({ headless: true });

		expect(processes).toHaveLength(2);
		expect(processes[0]!.shutdownCount()).toBe(1);
		expect(processes[1]!.contextsCreated).toBe(1);
		await session.close();
	});

	test('a second context failure after the retry surfaces instead of looping', async () => {
		const { processes, hooks } = createPoolHarness({
			contextFailuresPerProcess: [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
		});
		const browser = createHostBrowser(hooks);

		await expect(browser.launch({ headless: true })).rejects.toThrow(
			'Target.createBrowserContext failed',
		);
		// Exactly one retry: no third process is ever spawned.
		expect(processes).toHaveLength(2);
	});

	test('discardAll makes the next launch start a fresh browser', async () => {
		const { processes, hooks } = createPoolHarness();
		const browser = createHostBrowser(hooks);

		await browser.launch({ headless: true });
		browser.discardAll!();
		await browser.launch({ headless: true });

		expect(processes).toHaveLength(2);
		expect(processes[0]!.shutdownCount()).toBe(1);
	});
});

describe('browser process shutdown', () => {
	function fakeProcess(exitsOn: ReadonlyArray<'SIGTERM' | 'SIGKILL'>) {
		const signals: string[] = [];
		let markExited = (): void => undefined;
		const exited = new Promise<void>((resolve) => {
			markExited = resolve;
		});
		return {
			signals,
			child: {
				pid: 4242,
				exited,
				kill: (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') => {
					signals.push(signal);
					if (exitsOn.includes(signal)) {
						markExited();
					}
				},
			},
		};
	}

	test('a browser that exits on SIGTERM gets nothing more', async () => {
		const { child, signals } = fakeProcess(['SIGTERM']);
		const log: string[] = [];

		const outcome = await stopBrowserProcess(child, {
			executable: 'chrome',
			graceMs: 20,
			log: (line) => log.push(line),
		});

		expect(outcome).toBe('exited');
		expect(signals).toEqual(['SIGTERM']);
		expect(log).toEqual([]);
	});

	test('a browser that ignores SIGTERM gets SIGKILL after the grace period', async () => {
		const { child, signals } = fakeProcess(['SIGKILL']);
		const log: string[] = [];

		const outcome = await stopBrowserProcess(child, {
			executable: 'chrome',
			graceMs: 20,
			log: (line) => log.push(line),
		});

		expect(outcome).toBe('killed');
		expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
		expect(log).toEqual([
			'witness: browser pid 4242 (chrome) ignored SIGTERM for 20ms; sending SIGKILL.',
		]);
	});

	test('a browser that survives SIGKILL is abandoned instead of awaited forever', async () => {
		const { child, signals } = fakeProcess([]);
		const log: string[] = [];

		const outcome = await stopBrowserProcess(child, {
			executable: 'chrome',
			graceMs: 20,
			log: (line) => log.push(line),
		});

		expect(outcome).toBe('abandoned');
		expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
		expect(log.at(-1)).toBe(
			'witness: browser pid 4242 did not exit after SIGKILL; abandoning it.',
		);
	});
});

/**
 * A page whose listed CDP methods never answer; everything else answers at
 * once. `deliverPageEvent` pushes an event into the page session.
 */
function createHangingPageHarness(hanging: ReadonlySet<string>) {
	const sent: SentMessage[] = [];
	const messageListeners: Array<(data: string) => void> = [];
	const deliver = (frame: Record<string, unknown>): void => {
		const text = JSON.stringify(frame);
		for (const listener of messageListeners) {
			listener(text);
		}
	};
	const respond = (message: SentMessage): Record<string, unknown> => {
		if (message.method === 'Target.createBrowserContext') {
			return { browserContextId: 'context-1' };
		}
		if (message.method === 'Target.createTarget') {
			return { targetId: 'target-1' };
		}
		if (message.method === 'Target.attachToTarget') {
			return { sessionId: 'session-1' };
		}
		if (message.method === 'Page.captureScreenshot') {
			return { data: btoa('png') };
		}
		return {};
	};
	const socket: CdpSocket = {
		send: (data) => {
			const message = JSON.parse(data) as SentMessage;
			sent.push(message);
			if (hanging.has(message.method)) {
				return;
			}
			queueMicrotask(() => deliver({ id: message.id, result: respond(message) }));
		},
		close: () => undefined,
		onMessage: (listener) => {
			messageListeners.push(listener);
		},
		onClose: () => undefined,
	};
	const deliverPageEvent = (method: string, params: Record<string, unknown> = {}): void => {
		deliver({ sessionId: 'session-1', method, params });
	};
	return { socket, sent, deliverPageEvent };
}

async function openHangingPage(
	harness: ReturnType<typeof createHangingPageHarness>,
	options: { pageAnswerTimeoutMs?: number; screenshotTimeoutMs?: number } = {},
) {
	const { endpoint } = createFakeEndpoint();
	const connection = await connectCdpBrowser(endpoint, {
		openSocket: () => Promise.resolve(harness.socket),
		...options,
	});
	const session = await connection.createContextSession();
	return session.newPage();
}

describe('unanswered page', () => {
	test('an evaluation the page never answers fails with PageUnansweredError at the bound', async () => {
		const harness = createHangingPageHarness(new Set(['Runtime.evaluate']));
		const page = await openHangingPage(harness, { pageAnswerTimeoutMs: 30 });

		const evaluation = page.evaluate('document.title');
		await expect(evaluation).rejects.toBeInstanceOf(PageUnansweredError);
		await expect(evaluation).rejects.toThrow(
			'the page did not answer an evaluation within 30ms',
		);
		await expect(page.content()).rejects.toThrow(
			'the page did not answer a content read within 30ms',
		);
	});

	test('the page enables the Inspector domain so a renderer crash is heard', async () => {
		const harness = createHangingPageHarness(new Set());
		await openHangingPage(harness);

		expect(harness.sent.map((message) => message.method)).toContain('Inspector.enable');
	});

	test('a renderer crash fails pending and later calls at once and reports a page error', async () => {
		const harness = createHangingPageHarness(new Set(['Runtime.evaluate']));
		const page = await openHangingPage(harness, { pageAnswerTimeoutMs: 60_000 });
		const pageErrors: string[] = [];
		page.onPageError((error) => pageErrors.push(error.message));

		const pending = page.evaluate('document.title');
		const waiting = page.waitForExpression('false', 60_000);
		harness.deliverPageEvent('Inspector.targetCrashed');

		await expect(pending).rejects.toThrow("the page's renderer process crashed");
		await expect(waiting).rejects.toBeInstanceOf(PageUnansweredError);
		await expect(page.evaluate('1')).rejects.toBeInstanceOf(PageUnansweredError);
		expect(pageErrors).toEqual(["the page's renderer process crashed"]);
	});

	test('an in-page wait passes PageUnansweredError on instead of retrying until its deadline', async () => {
		let evaluateCalls = 0;
		const started = Date.now();
		await expect(
			waitForInPagePredicate({
				predicateExpression: 'true',
				timeoutMs: 5_000,
				describeTimeout: () => 'wait timed out',
				evaluateExpression: () => {
					evaluateCalls++;
					return Promise.reject(new PageUnansweredError('renderer gone'));
				},
			}),
		).rejects.toThrow('renderer gone');
		expect(evaluateCalls).toBe(1);
		expect(Date.now() - started).toBeLessThan(1_000);
	});
});

describe('screenshot', () => {
	test('brings the tab to the front before capturing', async () => {
		const harness = createHangingPageHarness(new Set());
		const page = await openHangingPage(harness);

		await page.screenshot('/unused.png');

		const methods = harness.sent.map((message) => message.method);
		const front = methods.indexOf('Page.bringToFront');
		expect(front).toBeGreaterThanOrEqual(0);
		expect(front).toBeLessThan(methods.indexOf('Page.captureScreenshot'));
	});

	test('a capture that produces no frame fails at the bound', async () => {
		const harness = createHangingPageHarness(new Set(['Page.captureScreenshot']));
		const page = await openHangingPage(harness, { screenshotTimeoutMs: 30 });

		await expect(page.screenshot('/unused.png')).rejects.toThrow(
			'Page.captureScreenshot produced no frame within 30ms.',
		);
	});

	test('the default bound is 10 seconds', () => {
		expect(SCREENSHOT_TIMEOUT_MS).toBe(10_000);
		expect(PAGE_ANSWER_TIMEOUT_MS).toBe(10_000);
	});
});

type FakeRect = { left: number; top: number; width: number; height: number };

/**
 * Runs the click-point probe against a one-element fake document: `receiver`
 * is what elementFromPoint returns (the element, a child, or an overlay).
 */
function runClickPoint(options: {
	rect: FakeRect;
	receiver: 'element' | 'child' | 'overlay' | 'none';
	viewport?: { width: number; height: number };
}) {
	const scrollCalls: unknown[] = [];
	const child = {};
	const overlay = {};
	const element = {
		disabled: false,
		scrollIntoView: (arg: unknown) => scrollCalls.push(arg),
		getBoundingClientRect: () => options.rect,
		contains: (node: unknown) => node === element || node === child,
	};
	const receivers = { element, child, overlay, none: null };
	const fakeDocument = {
		querySelector: () => element,
		elementFromPoint: () => receivers[options.receiver],
	};
	const viewport = options.viewport ?? { width: 800, height: 600 };
	const run = new Function(
		'document',
		'getComputedStyle',
		'innerWidth',
		'innerHeight',
		`return ${clickPointExpression('#target')};`,
	) as (...args: unknown[]) => { x: number; y: number } | null;
	const point = run(
		fakeDocument,
		() => ({ display: 'block', visibility: 'visible' }),
		viewport.width,
		viewport.height,
	);
	return { point, scrollCalls };
}

describe('click point', () => {
	const inView = { left: 100, top: 100, width: 40, height: 20 };

	test('returns the center when the element itself receives the point, after an instant scroll', () => {
		const { point, scrollCalls } = runClickPoint({ rect: inView, receiver: 'element' });

		expect(point).toEqual({ x: 120, y: 110 });
		expect(scrollCalls).toEqual([{ behavior: 'instant', block: 'center', inline: 'center' }]);
	});

	test('a descendant receiving the point still counts as the element', () => {
		expect(runClickPoint({ rect: inView, receiver: 'child' }).point).toEqual({
			x: 120,
			y: 110,
		});
	});

	test('an overlay covering the center keeps the probe waiting', () => {
		expect(runClickPoint({ rect: inView, receiver: 'overlay' }).point).toBeNull();
		expect(runClickPoint({ rect: inView, receiver: 'none' }).point).toBeNull();
	});

	test('a center outside the viewport keeps the probe waiting', () => {
		const below = { left: 100, top: 700, width: 40, height: 20 };
		const left = { left: -100, top: 100, width: 40, height: 20 };

		expect(runClickPoint({ rect: below, receiver: 'element' }).point).toBeNull();
		expect(runClickPoint({ rect: left, receiver: 'element' }).point).toBeNull();
	});

	test('a non-finite rect keeps the probe waiting', () => {
		const broken = { left: Number.NaN, top: 100, width: 40, height: 20 };

		expect(runClickPoint({ rect: broken, receiver: 'element' }).point).toBeNull();
	});
});

describe('request initiator frames', () => {
	test('frames come from the stack and its async parents, 1-based, capped at 12', () => {
		const frames = initiatorFrames({
			callFrames: [
				{
					functionName: 'load',
					url: 'http://app.test/main.js',
					lineNumber: 9,
					columnNumber: 4,
				},
			],
			parent: {
				description: 'await',
				callFrames: [
					{
						functionName: '',
						url: 'http://app.test/boot.js',
						lineNumber: 0,
						columnNumber: 0,
					},
				],
			},
		});

		expect(frames).toEqual([
			'load http://app.test/main.js:10:5',
			'-- await --',
			'(anonymous) http://app.test/boot.js:1:1',
		]);

		const deep = initiatorFrames({
			callFrames: Array.from({ length: 20 }, (_, index) => ({
				functionName: `f${index}`,
				url: 'http://app.test/a.js',
				lineNumber: index,
				columnNumber: 0,
			})),
		});
		expect(deep).toHaveLength(12);
		expect(initiatorFrames(undefined)).toBeNull();
		expect(initiatorFrames({ callFrames: [] })).toBeNull();
	});

	test('a finished request record carries initiatorStack', async () => {
		const harness = createHangingPageHarness(new Set());
		const page = await openHangingPage(harness);
		const requests: BrowserNetworkRequest[] = [];
		page.onNetworkRequest((request) => requests.push(request));

		harness.deliverPageEvent('Network.requestWillBeSent', {
			requestId: 'r1',
			type: 'Fetch',
			request: { url: 'http://app.test/api', method: 'GET' },
			timestamp: 1,
			initiator: {
				type: 'script',
				stack: {
					callFrames: [
						{
							functionName: 'save',
							url: 'http://app.test/app.js',
							lineNumber: 2,
							columnNumber: 7,
						},
					],
				},
			},
		});
		harness.deliverPageEvent('Network.loadingFinished', { requestId: 'r1', timestamp: 2 });
		harness.deliverPageEvent('Network.requestWillBeSent', {
			requestId: 'r2',
			type: 'Document',
			request: { url: 'http://app.test/', method: 'GET' },
			timestamp: 3,
			initiator: { type: 'other' },
		});
		harness.deliverPageEvent('Network.loadingFinished', { requestId: 'r2', timestamp: 4 });

		expect(requests.map((request) => request.initiatorStack)).toEqual([
			['save http://app.test/app.js:3:8'],
			null,
		]);
	});
});
