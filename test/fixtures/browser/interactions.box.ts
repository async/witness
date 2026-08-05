import { box } from '@async/witness';

// page.click is the minimal interaction primitive: it lets a box reach a
// user-made UI state (for example a counter at a known count) before an edit,
// so HMR state-preservation scenarios are expressible. Every click is receipt
// evidence; assertions stay in expect.page.*.
export default box(
	{ name: 'counter clicks update page state', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/');

		await expect.page.attribute(page, '#counter', 'data-idle');
		await expect.page.attribute(page, '#counter', 'data-idle', 'true');
		await expect.page.bodyText(page, { contains: 'clicked 0 times' });

		await page.click('#counter');
		await page.click('#counter');

		// null = the attribute must be absent.
		await expect.page.attribute(page, '#counter', 'data-idle', null);
		await expect.page.attribute(page, '#counter', 'data-clicks', '2');
		await expect.page.bodyText(page, {
			contains: 'clicked 2 times',
			notContains: 'clicked 0 times',
		});
		await expect.page.outcome(page, { failedRequests: 0 });
	},
);

// type/hover/press extend the same minimal-interaction contract as click:
// selector-string in, receipt evidence out, assertions in expect.page.*. The
// fixture reflects everything into attributes so waits stay event-driven.
export const InteractionVerbs = box(
	{ name: 'type hover and press reach form-made UI state', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/');

		// Typed text lands through real key events: data-keydowns proves the
		// keydown listener fired per character, not one insertText operation.
		await page.type('#field', 'hello');
		await expect.page.attribute(page, '#field', 'data-typed', 'hello');
		await expect.page.attribute(page, '#field', 'data-keydowns', '5');

		// Hover reveals :hover-made state.
		await page.hover('#hover-target');
		await expect.page.attribute(page, '#hover-target', 'data-hovered', 'true');

		// A chorded press reaches keyboard-made state.
		await page.press('#field', 'Enter', { modifiers: ['Meta'] });
		await expect.page.attribute(page, '#field', 'data-last-key', 'Meta+Enter');

		await expect.page.outcome(page, { consoleErrors: 0, failedRequests: 0 });
	},
);

export const TypeRecordsRedactedEvidence = box(
	{ name: 'typed text is redacted in receipts unless opted out', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/');

		// Default: redacted. Password fields are redacted even with redact: false.
		await page.type('#field', 'plain text');
		await page.type('#secret', 'hunter2', { redact: false });
		await expect.page.attribute(page, '#secret', 'data-typed', 'hunter2');
		await expect.page.clean(page);
	},
);

export const TypeIntoMissingFieldFails = box(
	{ name: 'typing into a missing field fails with the type timeout', modes: ['dev'] },
	async ({ browser }) => {
		const page = await browser.visit('/');

		await page.type('#missing-field', 'anything', { timeoutMs: 1500 });
	},
);

export const SelectorCounts = box(
	{ name: 'selector count assertions prove exact DOM cardinality', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/');

		await expect.page.count(page, '#counter', 1);
		await expect.page.count(page, '[data-missing-node]', 0);
		await expect.page.count(page, '#message, #counter', 2);
	},
);

export const CountMismatchFails = box(
	{ name: 'selector count fails when too many nodes match', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/');

		await expect.page.count(page, '#message, #counter', 1, { timeoutMs: 1500 });
	},
);

export const CleanPage = box(
	{ name: 'page clean shortcut proves healthy browser evidence', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/');

		await expect.page.clean(page);
	},
);

export const CleanPageFails = box(
	{ name: 'page clean shortcut fails on noisy page evidence', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/?noise=1');

		await expect.page.attribute(page, 'body', 'data-noise-settled', 'true');
		await expect.page.clean(page, { timeoutMs: 1500 });
	},
);

export const StaleTextFails = box(
	{ name: 'bodyText notContains fails while the text is still present', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/');

		await expect.page.bodyText(page, { contains: 'clicked 0 times' });
		// This must fail: nothing removes the initial counter text.
		await expect.page.bodyText(page, { notContains: 'clicked 0 times' }, { timeoutMs: 1500 });
	},
);

export const FailedRequestFails = box(
	{ name: 'failedRequests: 0 fails after a failed page request', modes: ['dev'] },
	async ({ browser, expect }) => {
		const page = await browser.visit('/?noise=1');

		// Event-driven settle: the page flags the body once the doomed request
		// has been rejected, so the failed-request evidence exists before the
		// assertion runs.
		await expect.page.attribute(page, 'body', 'data-noise-settled', 'true');
		// This must fail: the noise page made a request the browser rejected.
		await expect.page.outcome(page, { failedRequests: 0 });
	},
);
