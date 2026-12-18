import path from 'pathe';
import { afterEach, describe, expect, test } from 'vitest';
import { fileURLToPath } from '../src/file-url.ts';
import { discoverBoxes, runBoxes } from '../src/index.ts';
import type { DiscoveredBox, InteractionReaction, PageConnection } from '../src/index.ts';
import { detectBrowserAvailability, hostBrowser } from './support/host-browser.ts';
import { fileSystem } from './support/host-file-system.ts';

const FIXTURES_DIR = fileURLToPath(new URL('./fixtures', import.meta.url));
const TMP_ROOT = path.join(fileURLToPath(new URL('..', import.meta.url)), '.tmp');
const TEST_TIMEOUT_MS = 120_000;

const availability = await detectBrowserAvailability();
if (!availability.available) {
	console.warn(`browser-dependent tests skipped: ${availability.reason}`);
}

type InteractionEntry = {
	id: string;
	kind: string;
	selector?: string;
	reaction?: InteractionReaction;
};

type ReceiptBox = {
	name: string;
	status: string;
	error: { message: string } | null;
	pages: Array<{
		interactions: InteractionEntry[];
		navigations: Array<{ url: string; kind: string }>;
		connections: PageConnection[];
	}>;
	assertions: Array<{ name: string; status: string; witness?: string; observed?: unknown }>;
	timeline: Array<Record<string, unknown>>;
};

const temporaryRoots: string[] = [];

async function createFixtureProject(): Promise<string> {
	await fileSystem.mkdir(TMP_ROOT, { recursive: true });
	const base = await fileSystem.makeTempDirectory({
		dir: TMP_ROOT,
		prefix: 'witness-reactions-',
	});
	const root = await fileSystem.realPath(base);
	temporaryRoots.push(root);
	await fileSystem.copyDirectory(path.join(FIXTURES_DIR, 'browser'), root);
	return root;
}

async function runReactionBox(name: string): Promise<{ status: string; box: ReceiptBox }> {
	const root = await createFixtureProject();
	const discovery = await discoverBoxes({ root });
	const found = discovery.boxes.find((entry) => entry.box.name === name);
	expect(found, `box named '${name}'`).toBeDefined();
	const boxes: DiscoveredBox[] = [found!];
	const result = await runBoxes({ root, boxes, fileSystem, browser: hostBrowser });
	const receipt = JSON.parse(await fileSystem.readTextFile(result.receiptPath)) as {
		boxes: ReceiptBox[];
	};
	return { status: result.status, box: receipt.boxes[0]! };
}

afterEach(async () => {
	await Promise.all(
		temporaryRoots
			.splice(0)
			.map((dir) => fileSystem.remove(dir, { recursive: true, force: true })),
	);
});

describe.skipIf(!availability.available)('interaction reactions', () => {
	test(
		'a press records its requests, settle time, and paint in the receipt',
		async () => {
			const { status, box } = await runReactionBox(
				'a save press sends one request and stays in the page',
			);

			expect(status, box.error?.message).toBe('passed');
			const [press] = box.pages[0]!.interactions;
			expect(press).toMatchObject({
				id: 'page-1:interaction-1',
				kind: 'click',
				selector: '#save',
			});
			const reaction = press!.reaction!;
			expect(reaction.documentReplaced).toBe(false);
			expect(reaction.requests).toEqual([
				expect.objectContaining({
					method: 'POST',
					url: expect.stringContaining('/api/save'),
				}),
			]);
			expect(reaction.settledMs).toBeGreaterThanOrEqual(0);
			expect(reaction.nextPaintMs).toBeGreaterThanOrEqual(0);
			expect(reaction.quietMs).toBe(500);
			const assertion = box.assertions.find((entry) => entry.name === 'interaction');
			expect(assertion).toMatchObject({ status: 'passed', witness: 'driver' });
			expect(
				box.timeline.some((event) => event.type === 'interaction reaction recorded'),
			).toBe(true);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'a full reload fails documentReplaced: false and names the loaded document',
		async () => {
			const { status, box } = await runReactionBox(
				'a full reload where an in-page change was expected fails',
			);

			expect(status).toBe('failed');
			expect(box.error?.message).toContain('documentReplaced: expected false, observed true');
			expect(box.error?.message).toContain('reloaded=1');
			expect(box.pages[0]!.navigations).toEqual([
				expect.objectContaining({
					kind: 'document',
					url: expect.stringContaining('reloaded=1'),
				}),
			]);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'an in-page navigation is recorded as same-document',
		async () => {
			const { status, box } = await runReactionBox(
				'an in-page navigation does not replace the document',
			);

			expect(status, box.error?.message).toBe('passed');
			expect(box.pages[0]!.navigations).toEqual([
				expect.objectContaining({
					kind: 'same-document',
					url: expect.stringContaining('step=2'),
				}),
			]);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'request counts and duplicates are assertable, and a duplicate fails a no-duplicates check',
		async () => {
			const passing = await runReactionBox(
				'request counts and duplicates are assertable per interaction',
			);
			expect(passing.status, passing.box.error?.message).toBe('passed');
			expect(passing.box.pages[0]!.interactions[0]!.reaction!.duplicateRequests).toEqual([
				expect.objectContaining({ method: 'GET', count: 2 }),
			]);

			const failing = await runReactionBox(
				'a duplicate request fails a no-duplicates expectation',
			);
			expect(failing.status).toBe('failed');
			expect(failing.box.error?.message).toContain(
				'duplicateRequests: expected exactly 0, observed 1',
			);
			expect(failing.box.error?.message).toContain('/api/jobs x2');
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'a layout shift outside the pressed element fails a tight budget',
		async () => {
			const { status, box } = await runReactionBox('a layout shift over budget fails');

			expect(status).toBe('failed');
			expect(box.error?.message).toContain('layoutShift: expected at most 0.01, observed');
			const reaction = box.pages[0]!.interactions[0]!.reaction!;
			expect(reaction.layoutShift).toBeGreaterThan(0.01);
			expect(reaction.layoutShifts.length).toBeGreaterThan(0);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'slow work in a handler is a long task and delays the next paint',
		async () => {
			const { status, box } = await runReactionBox('slow work shows up as a long task');

			expect(status, box.error?.message).toBe('passed');
			const reaction = box.pages[0]!.interactions[0]!.reaction!;
			expect(reaction.longTasks[0]!.durationMs).toBeGreaterThanOrEqual(140);
			expect(reaction.nextPaintMs).toBeGreaterThanOrEqual(140);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'open event streams are counted, Vite HMR socket aside, and leaks fail an at-most check',
		async () => {
			const passing = await runReactionBox('open event streams are counted');
			expect(passing.status, passing.box.error?.message).toBe('passed');
			const connections = passing.box.pages[0]!.connections;
			expect(connections.filter((entry) => entry.kind === 'event-stream')).toHaveLength(3);
			expect(connections.filter((entry) => entry.viteHmr === true)).toHaveLength(1);

			const failing = await runReactionBox(
				'leaked event streams fail an at-most-one expectation',
			);
			expect(failing.status).toBe('failed');
			expect(failing.box.error?.message).toContain(
				'openConnections: expected at most 1, observed 2',
			);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'afterReload reloads before waiting, and memory-only state fails it',
		async () => {
			const passing = await runReactionBox('persisted status survives a refresh');
			expect(passing.status, passing.box.error?.message).toBe('passed');
			expect(passing.box.pages[0]!.interactions.map((entry) => entry.kind)).toEqual([
				'click',
				'reload',
			]);
			expect(passing.box.pages[0]!.interactions[1]!.reaction!.documentReplaced).toBe(true);

			const failing = await runReactionBox(
				'status that is not persisted fails the refresh check',
			);
			expect(failing.status).toBe('failed');
			expect(failing.box.error?.message).toContain('but it was "idle"');
		},
		TEST_TIMEOUT_MS,
	);

	test(
		'page.controls lists buttons from the accessibility tree with usable selectors',
		async () => {
			const { status, box } = await runReactionBox(
				'a controls sweep presses every enabled button',
			);

			expect(status, box.error?.message).toBe('passed');
			const listed = box.timeline.find((event) => event.type === 'page controls listed');
			expect(listed).toMatchObject({ witness: 'driver', count: 8 });
			expect(listed!.controls).toContainEqual({
				role: 'button',
				name: 'Save',
				selector: '#save',
			});
			expect(box.pages[0]!.interactions).toHaveLength(7);
		},
		TEST_TIMEOUT_MS,
	);
});
