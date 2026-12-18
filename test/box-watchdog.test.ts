import path from 'pathe';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { boundedTeardownStep, resolveBoxTimeoutMs } from '../src/box-watchdog.ts';
import { fileURLToPath } from '../src/file-url.ts';
import { box, PageUnansweredError, runBoxes } from '../src/index.ts';
import type {
	BoxRunFn,
	DiscoveredBox,
	WitnessBrowser,
	WitnessBrowserPage,
	WitnessBrowserSession,
} from '../src/index.ts';
import { fileSystem } from './support/host-file-system.ts';

const FIXTURES_DIR = fileURLToPath(new URL('./fixtures', import.meta.url));
const TMP_ROOT = path.join(fileURLToPath(new URL('..', import.meta.url)), '.tmp');
const TEST_TIMEOUT_MS = 60_000;

const temporaryRoots: string[] = [];

async function createFixtureProject(): Promise<string> {
	await fileSystem.mkdir(TMP_ROOT, { recursive: true });
	const base = await fileSystem.makeTempDirectory({ dir: TMP_ROOT, prefix: 'witness-watchdog-' });
	const root = await fileSystem.realPath(base);
	temporaryRoots.push(root);
	await fileSystem.copyDirectory(path.join(FIXTURES_DIR, 'basic'), root);
	return root;
}

function inlineBox(root: string, name: string, run: BoxRunFn): DiscoveredBox {
	return {
		file: path.join(root, 'inline.box.ts'),
		relativeFile: 'inline.box.ts',
		exportName: 'default',
		box: box(name, run),
	};
}

/**
 * A browser whose pages answer every call at once, except the overrides given.
 * `discards` counts discardAll() calls.
 */
function createFakeBrowser(options: {
	page?: Partial<WitnessBrowserPage>;
	sessionClose?(): Promise<void>;
}) {
	let discards = 0;
	const page = new Proxy({} as WitnessBrowserPage, {
		get: (_target, property: string) => {
			const override = options.page?.[property as keyof WitnessBrowserPage];
			if (override !== undefined) {
				return override;
			}
			if (property === 'then') {
				// Not a thenable, or awaiting newPage() would never settle.
				return undefined;
			}
			if (property.startsWith('on')) {
				return () => undefined;
			}
			if (property === 'content') {
				return () => Promise.resolve('<html></html>');
			}
			if (property === 'controls') {
				return () => Promise.resolve([]);
			}
			return () => Promise.resolve({ dispatchedAt: Date.now() });
		},
	});
	const session: WitnessBrowserSession = {
		newPage: () => Promise.resolve(page),
		close: options.sessionClose ?? (() => Promise.resolve()),
	};
	const browser: WitnessBrowser = {
		name: 'fake',
		launch: () => Promise.resolve(session),
		discardAll: () => {
			discards++;
		},
	};
	return { browser, discardCount: () => discards };
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(
		temporaryRoots
			.splice(0)
			.map((dir) => fileSystem.remove(dir, { recursive: true, force: true })),
	);
});

describe('box watchdog', () => {
	test(
		'a box that never settles fails with its last step and drops the browser pool',
		async () => {
			const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
			const root = await createFixtureProject();
			const { browser, discardCount } = createFakeBrowser({});
			const boxes = [
				inlineBox(root, 'hangs forever', async ({ receipt }) => {
					receipt.note('about to hang');
					await new Promise(() => undefined);
				}),
			];

			const result = await runBoxes({ root, boxes, fileSystem, browser, boxTimeoutMs: 200 });

			expect(result.status).toBe('failed');
			const message = result.boxes[0]?.error?.message ?? '';
			expect(message).toContain('box "hangs forever" did not finish within 200ms');
			expect(message).toContain('Last step: receipt note {"note":"about to hang"}');
			expect(message).toContain('Open handles: ');
			expect(discardCount()).toBe(1);
			expect(stderr).toHaveBeenCalledWith(message);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'a box that finishes in time is untouched by the watchdog',
		async () => {
			const root = await createFixtureProject();
			const { browser, discardCount } = createFakeBrowser({});
			const boxes = [inlineBox(root, 'quick', async () => undefined)];

			const result = await runBoxes({
				root,
				boxes,
				fileSystem,
				browser,
				boxTimeoutMs: 5_000,
			});

			expect(result.status).toBe('passed');
			expect(discardCount()).toBe(0);
		},
		TEST_TIMEOUT_MS,
	);

	test('WITNESS_BOX_TIMEOUT_MS sets the default; an explicit option wins', () => {
		vi.stubEnv('WITNESS_BOX_TIMEOUT_MS', '1234');
		try {
			expect(resolveBoxTimeoutMs(undefined)).toBe(1234);
			expect(resolveBoxTimeoutMs(50)).toBe(50);
			vi.stubEnv('WITNESS_BOX_TIMEOUT_MS', 'not a number');
			expect(resolveBoxTimeoutMs(undefined)).toBe(240_000);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe('capped teardown', () => {
	test('a step that hangs is reported and left behind; a throwing step counts as finished', async () => {
		let stalls = 0;
		const hung = await boundedTeardownStep(
			() => new Promise(() => undefined),
			20,
			() => stalls++,
		);
		const threw = await boundedTeardownStep(
			() => Promise.reject(new Error('close failed')),
			20,
			() => stalls++,
		);

		expect(hung).toBe('stalled');
		expect(threw).toBe('finished');
		expect(stalls).toBe(1);
	});

	test(
		'a browser close that never returns stops holding the box after the step bound',
		async () => {
			const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
			const root = await createFixtureProject();
			const { browser, discardCount } = createFakeBrowser({
				sessionClose: () => new Promise(() => undefined),
			});
			const boxes = [
				inlineBox(root, 'browser close hangs', async ({ browser: boxBrowser }) => {
					await boxBrowser.visit('/');
				}),
			];

			const result = await runBoxes({
				root,
				boxes,
				fileSystem,
				browser,
				teardownStepTimeoutMs: 100,
			});

			expect(result.status, result.boxes[0]?.error?.message).toBe('passed');
			expect(discardCount()).toBe(1);
			expect(stderr).toHaveBeenCalledWith(
				expect.stringContaining(
					'box "browser close hangs" teardown step "close browser pages" did not finish within 100ms',
				),
			);
			const receipt = JSON.parse(await fileSystem.readTextFile(result.receiptPath)) as {
				boxes: Array<{ timeline: Array<{ type: string; step?: string }> }>;
			};
			const types = receipt.boxes[0]!.timeline.map((event) => event.type);
			expect(types).toContain('teardown step stalled');
			// The dev server still closed after the stalled step.
			expect(types.indexOf('server closed')).toBeGreaterThan(
				types.indexOf('teardown step stalled'),
			);
		},
		TEST_TIMEOUT_MS,
	);
});

describe('unanswered page in assertions', () => {
	test(
		'expect.page reports a page that stopped answering instead of a plain mismatch',
		async () => {
			const root = await createFixtureProject();
			const unanswered = new PageUnansweredError("the page's renderer process crashed");
			const { browser } = createFakeBrowser({
				page: {
					waitForExpression: () => Promise.reject(unanswered),
					evaluate: () => Promise.reject(unanswered),
				},
			});
			const boxes = [
				inlineBox(root, 'page crashed', async ({ browser: boxBrowser, expect: check }) => {
					const page = await boxBrowser.visit('/');
					await check.page.text(page, '#message', 'anything');
				}),
			];

			const result = await runBoxes({ root, boxes, fileSystem, browser });

			expect(result.status).toBe('failed');
			expect(result.boxes[0]?.error?.message).toContain(
				"the page stopped answering: the page's renderer process crashed",
			);
		},
		TEST_TIMEOUT_MS,
	);
});
