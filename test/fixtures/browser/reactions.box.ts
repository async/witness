import { box } from '@async/witness';

// Every page verb returns the interaction it performed; expect.interaction
// declares what the page should have done in response, in the receipt's own
// reaction vocabulary.
export default box(
	{ name: 'a save press sends one request and stays in the page', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		const press = await page.click('#save');
		await expect.interaction(press, {
			documentReplaced: false,
			requests: { url: '/api/save', method: 'POST', exactly: 1 },
			duplicateRequests: 0,
			layoutShift: { atMost: 0 },
			nextPaintMs: { atMost: 2000 },
			settledMs: { atMost: 2000 },
		});
		await expect.page.text(page, '#status', 'saved');
	},
);

export const FullReloadFails = box(
	{ name: 'a full reload where an in-page change was expected fails', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		const press = await page.click('#reload-link');
		// This must fail: the link loads a new document.
		await expect.interaction(press, { documentReplaced: false });
	},
);

export const InPageNavigation = box(
	{ name: 'an in-page navigation does not replace the document', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		const press = await page.click('#push-nav');
		await expect.interaction(press, { documentReplaced: false, navigations: 1, requests: 0 });
		await expect.page.text(page, '#status', 'step 2');
	},
);

export const RequestCounts = box(
	{ name: 'request counts and duplicates are assertable per interaction', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		const press = await page.click('#save-twice');
		await expect.interaction(press, {
			requests: [
				{ url: '/api/jobs', exactly: 2 },
				{ url: '/api/user', exactly: 0 },
			],
			duplicateRequests: 1,
		});
	},
);

export const DuplicateRequestsFail = box(
	{ name: 'a duplicate request fails a no-duplicates expectation', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		const press = await page.click('#save-twice');
		// This must fail: the press sends GET /api/jobs twice.
		await expect.interaction(press, { duplicateRequests: 0 });
	},
);

export const LayoutShiftFails = box(
	{ name: 'a layout shift over budget fails', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		const press = await page.click('#shift');
		// This must fail: the banner pushes the content below it down.
		await expect.interaction(press, { layoutShift: { atMost: 0.01 } });
	},
);

export const LongTask = box(
	{ name: 'slow work shows up as a long task', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		const press = await page.click('#slow-work');
		await expect.interaction(press, { longTasks: { atLeast: 1 }, requests: 0 });
		await expect.page.text(page, '#status', 'worked');
	},
);

export const OpenStreams = box(
	{ name: 'open event streams are counted', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		for (let press = 0; press < 3; press++) {
			await page.click('#open-stream');
		}
		await expect.page.text(page, '#status', 'streams 3');
		await expect.page.outcome(page, {
			openConnections: { kind: 'event-stream', url: '/api/events', exactly: 3 },
		});
	},
);

export const LeakedStreamsFail = box(
	{ name: 'leaked event streams fail an at-most-one expectation', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		await page.click('#open-stream');
		await page.click('#open-stream');
		// This must fail: two streams stay open.
		await expect.page.outcome(page, { openConnections: { atMost: 1 } });
	},
);

export const SurvivesRefresh = box(
	{ name: 'persisted status survives a refresh', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		await page.click('#persist');
		await expect.page.text(page, '#status', 'persisted');
		await expect.page.text(page, '#status', 'persisted', { afterReload: true });
	},
);

export const LostOnRefreshFails = box(
	{ name: 'status that is not persisted fails the refresh check', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		await page.click('#save');
		await expect.page.text(page, '#status', 'saved');
		// This must fail: the saved status lives only in memory.
		await expect.page.text(page, '#status', 'saved', { afterReload: true, timeoutMs: 1500 });
	},
);

export const ControlsSweep = box(
	{ name: 'a controls sweep presses every enabled button', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/reactions.html');

		const buttons = await page.controls({ role: 'button' });
		const enabled = buttons.filter((control) => !control.disabled);
		for (const control of enabled) {
			await page.click(control.selector);
		}
		await expect.page.outcome(page, { interactions: { click: enabled.length } });
	},
);
