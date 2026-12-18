import { describe, expect, test } from 'vitest';
import { countMismatch, diffInteractionReaction } from '../src/expect.ts';
import { computeInteractionReaction, EMPTY_PAGE_ACTIVITY } from '../src/page-activity.ts';
import type { ReactionInput } from '../src/page-activity.ts';

const START = 1_000_000;

function reactionInput(overrides: Partial<ReactionInput>): ReactionInput {
	return {
		interactionId: 'page-1:interaction-1',
		startedAt: START,
		windowEnd: START + 5_000,
		quietMs: 500,
		page: EMPTY_PAGE_ACTIVITY,
		requests: [],
		navigations: [],
		...overrides,
	};
}

describe('interaction reactions', () => {
	test('a page with no activity settles at once and replaces nothing', () => {
		const reaction = computeInteractionReaction(reactionInput({}));

		expect(reaction).toMatchObject({
			documentReplaced: false,
			navigations: [],
			requests: [],
			duplicateRequests: [],
			layoutShift: 0,
			nextPaintMs: null,
			settledMs: 0,
			quietMs: 500,
			longTasks: [],
		});
	});

	test('settling waits for pending requests and the last DOM change before a quiet period', () => {
		const reaction = computeInteractionReaction(
			reactionInput({
				page: { ...EMPTY_PAGE_ACTIVITY, mutations: [START + 5, START + 210] },
				requests: [
					{
						requestId: '1',
						url: 'http://app.test/api/save',
						method: 'POST',
						resourceType: 'Fetch',
						startedAt: START + 10,
						endedAt: START + 200,
					},
				],
			}),
		);

		expect(reaction.settledMs).toBe(210);
		expect(reaction.requests).toEqual([
			{ method: 'POST', url: 'http://app.test/api/save', resourceType: 'Fetch' },
		]);
	});

	test('a request still pending at the end of the window means the page never settled', () => {
		const reaction = computeInteractionReaction(
			reactionInput({
				windowEnd: START + 2_000,
				requests: [
					{
						requestId: '1',
						url: 'http://app.test/api/slow',
						method: 'GET',
						resourceType: 'Fetch',
						startedAt: START + 10,
						endedAt: null,
					},
				],
			}),
		);

		expect(reaction.settledMs).toBeNull();
	});

	test('event streams and websockets stay open without blocking settling', () => {
		const reaction = computeInteractionReaction(
			reactionInput({
				requests: [
					{
						requestId: '1',
						url: 'http://app.test/api/events',
						method: 'GET',
						resourceType: 'EventSource',
						startedAt: START + 10,
						endedAt: null,
					},
				],
			}),
		);

		expect(reaction.settledMs).toBe(0);
		expect(reaction.requests).toHaveLength(1);
	});

	test('the same request sent twice is flagged as a duplicate, and later requests stay out', () => {
		const request = (requestId: string, url: string, startedAt: number) => ({
			requestId,
			url,
			method: 'GET',
			resourceType: 'Fetch',
			startedAt,
			endedAt: startedAt + 20,
		});
		const reaction = computeInteractionReaction(
			reactionInput({
				requests: [
					request('0', 'http://app.test/before', START - 50),
					request('1', 'http://app.test/api/jobs', START + 10),
					request('2', 'http://app.test/api/jobs', START + 15),
					request('3', 'http://app.test/api/user', START + 20),
					// A poll long after the page settled is not this interaction's request.
					request('4', 'http://app.test/api/jobs', START + 3_000),
				],
			}),
		);

		expect(reaction.requests.map((entry) => entry.url)).toEqual([
			'http://app.test/api/jobs',
			'http://app.test/api/jobs',
			'http://app.test/api/user',
		]);
		expect(reaction.duplicateRequests).toEqual([
			{ method: 'GET', url: 'http://app.test/api/jobs', count: 2 },
		]);
	});

	test('a document navigation marks the document as replaced; a same-document one does not', () => {
		const replaced = computeInteractionReaction(
			reactionInput({
				navigations: [
					{ url: 'http://app.test/?reloaded=1', kind: 'document', at: START + 30 },
				],
			}),
		);
		const inPage = computeInteractionReaction(
			reactionInput({
				navigations: [
					{ url: 'http://app.test/next', kind: 'same-document', at: START + 30 },
				],
			}),
		);

		expect(replaced.documentReplaced).toBe(true);
		expect(inPage.documentReplaced).toBe(false);
		expect(inPage.navigations).toEqual([
			{ url: 'http://app.test/next', kind: 'same-document' },
		]);
	});

	test('layout shift sums only shifts that moved something outside the pressed element', () => {
		const reaction = computeInteractionReaction(
			reactionInput({
				page: {
					...EMPTY_PAGE_ACTIVITY,
					shifts: [
						{ value: 0.05, at: START + 40, outsideTarget: true, sources: ['main'] },
						{
							value: 0.2,
							at: START + 45,
							outsideTarget: false,
							sources: ['button#grow'],
						},
						{ value: 0.01, at: START + 50, outsideTarget: true, sources: ['p'] },
						{ value: 0.3, at: START - 100, outsideTarget: true, sources: ['header'] },
					],
				},
			}),
		);

		expect(reaction.layoutShift).toBe(0.06);
		expect(reaction.layoutShifts.map((shift) => shift.sources)).toEqual([['main'], ['p']]);
	});

	test('next paint runs from the first input event to the paint after the last one', () => {
		const reaction = computeInteractionReaction(
			reactionInput({
				page: {
					...EMPTY_PAGE_ACTIVITY,
					inputs: [
						{
							mark: 'page-1:interaction-1',
							type: 'pointerdown',
							at: START + 2,
							paintAt: START + 18,
						},
						{
							mark: 'page-1:interaction-1',
							type: 'click',
							at: START + 3,
							paintAt: START + 140,
						},
						{
							mark: 'page-1:interaction-0',
							type: 'click',
							at: START - 400,
							paintAt: START - 380,
						},
					],
					longTasks: [{ at: START + 4, durationMs: 120 }],
				},
			}),
		);

		expect(reaction.nextPaintMs).toBe(138);
		expect(reaction.longTasks).toEqual([{ atMs: 4, durationMs: 120 }]);
	});

	test('next paint is null while an input event still waits for its paint', () => {
		const reaction = computeInteractionReaction(
			reactionInput({
				page: {
					...EMPTY_PAGE_ACTIVITY,
					inputs: [
						{
							mark: 'page-1:interaction-1',
							type: 'click',
							at: START + 2,
							paintAt: null,
						},
					],
				},
			}),
		);

		expect(reaction.nextPaintMs).toBeNull();
	});
});

describe('interaction expectations', () => {
	const quietReaction = computeInteractionReaction(reactionInput({}));

	test('count expectations accept a plain number or exactly/atMost/atLeast bounds', () => {
		expect(countMismatch(2, 2)).toBeNull();
		expect(countMismatch(0, 1)).toBe('expected exactly 0, observed 1');
		expect(countMismatch({ atMost: 1 }, 3)).toBe('expected at most 1, observed 3');
		expect(countMismatch({ atLeast: 1, atMost: 2 }, 0)).toBe('expected at least 1, observed 0');
	});

	test('request expectations filter by URL fragment and method and report every mismatch', () => {
		const reaction = {
			...quietReaction,
			requests: [
				{ method: 'GET', url: 'http://app.test/api/jobs', resourceType: 'Fetch' },
				{ method: 'POST', url: 'http://app.test/api/save', resourceType: 'Fetch' },
			],
		};

		expect(
			diffInteractionReaction(
				{
					requests: [
						{ url: '/api/jobs', exactly: 0 },
						{ method: 'post', atMost: 1 },
					],
				},
				reaction,
			),
		).toEqual([
			"requests to '/api/jobs': expected exactly 0, observed 1 (GET http://app.test/api/jobs)",
		]);
	});

	test('a missing paint or settle fails its budget with the reason, not a number', () => {
		const reaction = { ...quietReaction, nextPaintMs: null, settledMs: null };

		expect(
			diffInteractionReaction(
				{ nextPaintMs: { atMost: 100 }, settledMs: { atMost: 100 } },
				reaction,
			),
		).toEqual([
			'nextPaintMs: expected at most 100, but no paint after the input was observed',
			'settledMs: expected at most 100, but the page never stayed quiet for 500ms',
		]);
	});
});
