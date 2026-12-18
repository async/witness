import {
	getInteractionWindow,
	getPageDriver,
	PageUnansweredError,
	settleInteraction,
	settleLatestInteraction,
	syncTrackedEvents,
	trackedEventCountExpression,
	trackedEventMatchCountExpression,
	trackedEventMatchesDetail,
} from './browser.ts';
import type { InteractionReceipt, PageHandle } from './browser.ts';
import { DEFAULT_SETTLE_QUIET_MS } from './page-activity.ts';
import type { InteractionReaction } from './page-activity.ts';
import { glob } from 'tinyglobby';
import type { EvidenceStore } from './evidence.ts';
import { classifyEditOutcome, WitnessTimeoutError } from './evidence.ts';
import type { WitnessFileSystem } from './filesystem.ts';
import { resolveWithinRoot } from './project.ts';
import type {
	ArtifactHandle,
	ArtifactJsonPredicate,
	ArtifactTextExpectation,
	AssertionRecord,
	BodyTextExpectation,
	BuildForbidsOptions,
	BuildHandle,
	CountExpectation,
	EditEnvironmentExpectation,
	EditExpectation,
	EditOutcomePredicate,
	EditReceipt,
	EnvironmentEditOutcome,
	EnvironmentResponse,
	ExpectApi,
	ExpectWaitOptions,
	InteractionExpectation,
	InteractionWaitOptions,
	PageExpectApi,
	PageOutcomeExpectation,
	PageWaitOptions,
	RequestCountExpectation,
	ResponseExpectation,
} from './types.ts';

export class WitnessAssertionError extends Error {}

/** Artifact extensions `expect.build.forbids` scans when no glob is given. */
const TEXT_ARTIFACT_EXTENSIONS = ['.js', '.mjs', '.cjs', '.html', '.json', '.css', '.map', '.txt'];

/**
 * How long an environment may stay silent after its hotUpdate hook observed
 * the edit before `expect.edit` settles the outcome as "no further reaction".
 * Vite emits hot payloads in the same hook dispatch (sub-millisecond in
 * recorded receipts), so half a second is a wide margin; any new evidence
 * event restarts the window. 500ms matches the de-facto quiet-window standard
 * (Playwright and Puppeteer network-idle).
 */
const QUIET_WINDOW_MS = 500;
const CLEAN_PAGE_OUTCOME: PageOutcomeExpectation = {
	navigations: 0,
	consoleErrors: 0,
	failedRequests: 0,
};

/** Normalizes a `string | string[]` expectation field to an array. */
function toFragmentList(value: string | string[] | undefined): string[] {
	if (value === undefined) {
		return [];
	}
	return typeof value === 'string' ? [value] : value;
}

export function createExpectApi(options: {
	store: EvidenceStore;
	receiptPath: string;
	defaultTimeoutMs: number;
	root: string;
	fileSystem: WitnessFileSystem;
	getEnvironmentKind(name: string): EnvironmentEditOutcome['kind'];
	onAssertion(record: AssertionRecord): void;
}): ExpectApi {
	const {
		store,
		receiptPath,
		defaultTimeoutMs,
		root,
		fileSystem,
		getEnvironmentKind,
		onAssertion,
	} = options;

	const passAssertion = (
		name: string,
		environment: string | null,
		change: EditReceipt | null,
		expected?: unknown,
	): void => {
		onAssertion({
			name,
			environment,
			editId: change?.id ?? null,
			status: 'passed',
			message: null,
			...(expected === undefined ? {} : { expected }),
		});
	};

	const failAssertion = (
		name: string,
		environment: string | null,
		change: EditReceipt | null,
		message: string,
		detail?: { expected?: unknown; observed?: unknown },
	): never => {
		onAssertion({
			name,
			environment,
			editId: change?.id ?? null,
			status: 'failed',
			message,
			...(detail?.expected === undefined ? {} : { expected: detail.expected }),
			...(detail?.observed === undefined ? {} : { observed: detail.observed }),
		});
		throw new WitnessAssertionError(`${message}\nReceipt: ${receiptPath}`);
	};

	const errorMessage = (error: unknown): string =>
		error instanceof Error ? error.message : String(error);

	const classify = (
		environment: string,
		change: EditReceipt,
	): ReturnType<typeof classifyEditOutcome> => {
		return classifyEditOutcome({
			store,
			environmentName: environment,
			kind: getEnvironmentKind(environment),
			edit: change,
		});
	};

	type SettleProgress =
		| { kind: 'settled'; outcome: EnvironmentEditOutcome }
		| { kind: 'new-evidence' };

	const resolveOutcome = async (
		environment: string,
		change: EditReceipt,
		timeoutMs: number,
		settleQuietly: boolean,
	): Promise<EnvironmentEditOutcome> => {
		const deadline = Date.now() + timeoutMs;
		while (true) {
			const { settled, hookSeen, outcome } = classify(environment, change);
			if (settled) {
				return outcome;
			}
			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				if (hookSeen) {
					// The environment observed the change but sent no terminal
					// payload ("no update happened"); report the partial outcome.
					return outcome;
				}
				throw new WitnessTimeoutError(
					`timed out after ${timeoutMs}ms waiting for environment '${environment}' to settle its Vite reaction to the edit of ${change.file} (${store.events.length} Vite evidence events observed so far)`,
				);
			}
			// Once the environment's hotUpdate hook observed the edit, Vite
			// emits any hot payloads in the same dispatch — so when the
			// expectation needs no future positive evidence, a short window of
			// silence settles the outcome as "no further reaction" instead of
			// sleeping until the deadline. New evidence restarts the window.
			const quietEligible = settleQuietly && hookSeen;
			const waitMs = quietEligible ? Math.min(QUIET_WINDOW_MS, remainingMs) : remainingMs;
			const eventCountBefore = store.events.length;
			try {
				const progress = await store.waitUntil<SettleProgress>(
					`environment '${environment}' to settle its Vite reaction to the edit of ${change.file}`,
					() => {
						const current = classify(environment, change);
						if (current.settled) {
							return { kind: 'settled', outcome: current.outcome };
						}
						if (store.events.length > eventCountBefore) {
							return { kind: 'new-evidence' };
						}
						return undefined;
					},
					waitMs,
				);
				if (progress.kind === 'settled') {
					return progress.outcome;
				}
				// New evidence arrived: reclassify and restart the quiet window.
			} catch (error) {
				if (!(error instanceof WitnessTimeoutError)) {
					throw error;
				}
				if (quietEligible) {
					// Hook seen and a full quiet window of silence: the
					// environment's reaction is final.
					return classify(environment, change).outcome;
				}
				// The full deadline elapsed; the loop top reports it.
			}
		}
	};

	const moduleMatchesPath = (
		module: { url: string; id: string | null; file: string | null },
		modulePath: string,
	): boolean =>
		module.url === modulePath ||
		module.id === modulePath ||
		(module.file !== null && (module.file === modulePath || module.file.endsWith(modulePath)));

	const summarizeOutcome = (outcome: EnvironmentEditOutcome): Record<string, unknown> => ({
		hmr: outcome.hmr,
		invalidated: outcome.invalidated.map((mod) => mod.url),
		messages: outcome.messages.map((message) => message.name),
		restart: outcome.restart,
		error: outcome.error,
	});

	const diffEnvironmentOutcome = (
		name: string,
		expected: EditEnvironmentExpectation,
		outcome: EnvironmentEditOutcome,
		mismatches: string[],
	): void => {
		if (expected.hmr !== undefined && outcome.hmr !== expected.hmr) {
			mismatches.push(`${name}.hmr: expected '${expected.hmr}', observed '${outcome.hmr}'`);
		}
		if (expected.invalidated !== undefined) {
			const seen = outcome.invalidated.map((mod) => mod.url).join(', ');
			if (expected.invalidated.length === 0) {
				if (outcome.invalidated.length > 0) {
					mismatches.push(
						`${name}.invalidated: expected no invalidated modules, observed: ${seen}`,
					);
				}
			} else {
				for (const modulePath of expected.invalidated) {
					const matched = outcome.invalidated.some((mod) =>
						moduleMatchesPath(mod, modulePath),
					);
					if (!matched) {
						mismatches.push(
							`${name}.invalidated: expected ${modulePath} to be invalidated, observed: ${seen || '(none)'}`,
						);
					}
				}
			}
		}
		if (expected.messages !== undefined) {
			const seenNames = [...new Set(outcome.messages.map((message) => message.name))];
			for (const messageName of expected.messages) {
				if (!seenNames.includes(messageName)) {
					mismatches.push(
						`${name}.messages: expected a '${messageName}' hot message, observed: ${seenNames.join(', ') || '(none)'}`,
					);
				}
			}
		}
		if (expected.error === undefined) {
			// Naming an environment fails closed: no error expectation means
			// the environment must not have reported an error.
			if (outcome.error !== null) {
				mismatches.push(
					`${name}.error: expected no error, observed: ${JSON.stringify(outcome.error)}`,
				);
			}
			return;
		}
		if (outcome.error === null) {
			mismatches.push(
				`${name}.error: expected an error matching ${JSON.stringify(expected.error)}, observed none`,
			);
			return;
		}
		for (const [key, value] of Object.entries(expected.error)) {
			if (JSON.stringify(outcome.error[key]) !== JSON.stringify(value)) {
				mismatches.push(
					`${name}.error.${key}: expected ${JSON.stringify(value)}, observed ${JSON.stringify(outcome.error[key])}`,
				);
			}
		}
	};

	const checkServerRestarted = async (
		change: EditReceipt,
		timeoutMs: number,
		mismatches: string[],
	): Promise<void> => {
		let restartSeq = 0;
		try {
			const restart = await store.waitUntil(
				`the Vite dev server to restart after editing ${change.file}`,
				() =>
					store.events.find(
						(event) => event.kind === 'server-restart' && event.seq > change.seq,
					),
				timeoutMs,
			);
			restartSeq = restart.seq;
		} catch {
			mismatches.push(
				`server: expected the dev server to restart after editing ${change.file}, but no restart was observed within ${timeoutMs}ms`,
			);
			return;
		}
		// Settle on the restarted server accepting connections again, so the
		// box does not tear the server down mid-restart.
		try {
			await store.waitUntil(
				'the restarted Vite dev server to start listening again',
				() =>
					store.events.find(
						(event) => event.kind === 'server-listening' && event.seq > restartSeq,
					),
				timeoutMs,
			);
		} catch {
			mismatches.push(
				`server: the dev server began restarting after editing ${change.file}, but it did not start listening again within ${timeoutMs}ms`,
			);
		}
	};

	/** The expectation with predicates made JSON-safe for the receipt record. */
	const serializableExpectation = (expectation: EditExpectation): Record<string, unknown> =>
		Object.fromEntries(
			Object.entries(expectation).map(([key, value]) => [
				key,
				typeof value === 'function' ? '(predicate)' : value,
			]),
		);

	const expectEdit = async (
		change: EditReceipt,
		expectation: EditExpectation,
		waitOptions?: ExpectWaitOptions,
	): Promise<void> => {
		const timeoutMs = waitOptions?.timeoutMs ?? defaultTimeoutMs;
		const mismatches: string[] = [];
		const observed: Record<string, unknown> = {};

		if (expectation.server !== undefined) {
			await checkServerRestarted(change, timeoutMs, mismatches);
		}

		const environmentNames = Object.keys(expectation).filter(
			(name) => name !== 'server' && expectation[name] !== undefined,
		);
		for (const name of environmentNames) {
			const expected = expectation[name] as EditEnvironmentExpectation | EditOutcomePredicate;
			// Quiet settling applies only when the expectation needs no future
			// positive evidence: an expected update/reload/error must keep the
			// full bounded wait. Expected messages extend the wait separately.
			const settleQuietly =
				typeof expected === 'object' &&
				(expected.hmr === undefined || expected.hmr === 'none') &&
				expected.error === undefined;
			let outcome: EnvironmentEditOutcome;
			try {
				outcome = await resolveOutcome(name, change, timeoutMs, settleQuietly);
			} catch (error) {
				mismatches.push(`${name}: could not gather edit evidence — ${errorMessage(error)}`);
				continue;
			}
			const expectedMessages =
				typeof expected === 'object' && expected.messages !== undefined
					? expected.messages
					: [];
			if (expectedMessages.length > 0) {
				// An environment can settle (hook seen, nothing invalidated)
				// before the framework broadcasts its hot messages; expected
				// messages extend the wait, event-driven, until they arrive.
				try {
					outcome = await store.waitUntil(
						`environment '${name}' to broadcast hot message(s) ${expectedMessages.join(', ')}`,
						() => {
							const current = classify(name, change).outcome;
							const seenNames = new Set(
								current.messages.map((message) => message.name),
							);
							return expectedMessages.every((messageName) =>
								seenNames.has(messageName),
							)
								? current
								: undefined;
						},
						timeoutMs,
					);
				} catch {
					// The diff below reports exactly which messages never came.
					outcome = classify(name, change).outcome;
				}
			}
			observed[name] = summarizeOutcome(outcome);
			if (typeof expected === 'function') {
				const accepted = await expected(outcome);
				if (!accepted) {
					mismatches.push(
						`${name}: custom outcome predicate rejected ${JSON.stringify(summarizeOutcome(outcome))}`,
					);
				}
				continue;
			}
			diffEnvironmentOutcome(name, expected, outcome, mismatches);
		}

		if (mismatches.length > 0) {
			failAssertion(
				'edit',
				null,
				change,
				`the reaction to editing ${change.file} did not match the expectation:\n  - ${mismatches.join('\n  - ')}`,
				{ expected: serializableExpectation(expectation), observed },
			);
		}
		passAssertion('edit', null, change, serializableExpectation(expectation));
	};

	const selectorExpression = (selector: string): string =>
		`document.querySelector(${JSON.stringify(selector)})`;

	const styleValueExpression = (selector: string, property: string): string =>
		// getPropertyValue covers kebab-case names; indexed access covers camelCase.
		`(getComputedStyle(${selectorExpression(selector)}).getPropertyValue(${JSON.stringify(property)}) || getComputedStyle(${selectorExpression(selector)})[${JSON.stringify(property)}])`;

	const readPageState = async (page: PageHandle, expression: string): Promise<unknown> => {
		const driver = getPageDriver(page, 'expect.page');
		try {
			return await driver.page.evaluate(expression);
		} catch (error) {
			if (error instanceof PageUnansweredError) {
				throw error;
			}
			return undefined;
		}
	};

	const expectPageCondition = async (args: {
		assertion: string;
		page: PageHandle;
		condition: string;
		timeoutMs: number;
		afterReload?: boolean;
		describeFailure(): Promise<string>;
	}): Promise<void> => {
		const { assertion, page, condition, timeoutMs, describeFailure } = args;
		const driver = getPageDriver(page, `expect.${assertion}`);
		if (args.afterReload === true) {
			await page.reload();
		}
		try {
			await driver.page.waitForExpression(condition, timeoutMs);
		} catch (waitError) {
			const description =
				waitError instanceof PageUnansweredError
					? `the page stopped answering: ${waitError.message}`
					: await describeFailure().catch(
							(error: unknown) =>
								`the page stopped answering: ${errorMessage(error)}`,
						);
			failAssertion(
				assertion,
				driver.record.environment,
				null,
				`${description} (page ${page.url}, waited ${timeoutMs}ms)`,
			);
		}
		passAssertion(assertion, driver.record.environment, null);
	};

	const pageNamespace: PageExpectApi = {
		text: async (page, selector, expected, waitOptions?: PageWaitOptions): Promise<void> => {
			const element = selectorExpression(selector);
			await expectPageCondition({
				assertion: 'page.text',
				page,
				condition: `(() => { const el = ${element}; return el !== null && (el.textContent ?? '').trim() === ${JSON.stringify(expected)}; })()`,
				timeoutMs: waitOptions?.timeoutMs ?? defaultTimeoutMs,
				afterReload: waitOptions?.afterReload,
				describeFailure: async () => {
					const actual = await readPageState(
						page,
						`(() => { const el = ${element}; return el === null ? null : (el.textContent ?? '').trim(); })()`,
					);
					if (actual === null) {
						return `expected '${selector}' to have text ${JSON.stringify(expected)}, but no element matched the selector`;
					}
					return `expected '${selector}' to have text ${JSON.stringify(expected)}, but it was ${JSON.stringify(actual)}`;
				},
			});
		},
		bodyText: async (
			page,
			expectation: BodyTextExpectation,
			waitOptions?: PageWaitOptions,
		): Promise<void> => {
			const conditions: string[] = [];
			const requirements: string[] = [];
			if (expectation.contains !== undefined) {
				conditions.push(
					`(document.body?.textContent ?? '').includes(${JSON.stringify(expectation.contains)})`,
				);
				requirements.push(`contain ${JSON.stringify(expectation.contains)}`);
			}
			if (expectation.notContains !== undefined) {
				conditions.push(
					`!(document.body?.textContent ?? '').includes(${JSON.stringify(expectation.notContains)})`,
				);
				requirements.push(`stop containing ${JSON.stringify(expectation.notContains)}`);
			}
			if (conditions.length === 0) {
				failAssertion(
					'page.bodyText',
					null,
					null,
					'expect.page.bodyText needs a contains and/or notContains expectation.',
				);
			}
			await expectPageCondition({
				assertion: 'page.bodyText',
				page,
				condition: conditions.join(' && '),
				timeoutMs: waitOptions?.timeoutMs ?? defaultTimeoutMs,
				afterReload: waitOptions?.afterReload,
				describeFailure: async () =>
					`expected the page body text to ${requirements.join(' and ')}, but it never did`,
			});
		},
		attribute: async (
			page,
			selector,
			attributeName,
			expected?: string | null,
			waitOptions?: PageWaitOptions,
		): Promise<void> => {
			const element = selectorExpression(selector);
			const attributeValue = `${element}?.getAttribute(${JSON.stringify(attributeName)})`;
			// null = the element must exist without the attribute (absence);
			// undefined = the attribute must be present with any value.
			const condition =
				expected === null
					? `(() => { const el = ${element}; return el !== null && !el.hasAttribute(${JSON.stringify(attributeName)}); })()`
					: expected === undefined
						? `(${attributeValue}) !== null && (${attributeValue}) !== undefined`
						: `(${attributeValue}) === ${JSON.stringify(expected)}`;
			await expectPageCondition({
				assertion: 'page.attribute',
				page,
				condition,
				timeoutMs: waitOptions?.timeoutMs ?? defaultTimeoutMs,
				afterReload: waitOptions?.afterReload,
				describeFailure: async () => {
					const actual = await readPageState(
						page,
						`(() => { const el = ${element}; return el === null ? { missing: true } : { value: el.getAttribute(${JSON.stringify(attributeName)}) }; })()`,
					);
					if ((actual as { missing?: boolean } | undefined)?.missing === true) {
						return `expected '${selector}' to ${expected === null ? `exist without attribute '${attributeName}'` : `have attribute '${attributeName}'`}, but no element matched the selector`;
					}
					const value = (actual as { value?: string | null } | undefined)?.value ?? null;
					if (expected === null) {
						return `expected '${selector}' to lose attribute '${attributeName}', but the element still carries it`;
					}
					if (expected === undefined) {
						return `expected '${selector}' to have attribute '${attributeName}', but it was absent`;
					}
					return `expected '${selector}' attribute '${attributeName}' to be ${JSON.stringify(expected)}, but it was ${JSON.stringify(value)}`;
				},
			});
		},
		exists: async (page, selector, waitOptions?: PageWaitOptions): Promise<void> => {
			await expectPageCondition({
				assertion: 'page.exists',
				page,
				condition: `${selectorExpression(selector)} !== null`,
				timeoutMs: waitOptions?.timeoutMs ?? defaultTimeoutMs,
				afterReload: waitOptions?.afterReload,
				describeFailure: async () =>
					`expected an element matching '${selector}' to exist in the DOM, but none appeared`,
			});
		},
		count: async (page, selector, expected, waitOptions?: PageWaitOptions): Promise<void> => {
			const driver = getPageDriver(page, 'expect.page.count');
			if (!Number.isSafeInteger(expected) || expected < 0) {
				failAssertion(
					'page.count',
					driver.record.environment,
					null,
					`expect.page.count expected count must be a non-negative integer, got ${JSON.stringify(expected)}`,
				);
			}
			const countExpression = `document.querySelectorAll(${JSON.stringify(selector)}).length`;
			await expectPageCondition({
				assertion: 'page.count',
				page,
				condition: `${countExpression} === ${expected}`,
				timeoutMs: waitOptions?.timeoutMs ?? defaultTimeoutMs,
				afterReload: waitOptions?.afterReload,
				describeFailure: async () => {
					const actual = await readPageState(page, countExpression);
					const observed = typeof actual === 'number' ? actual : 'unknown';
					return `expected '${selector}' to match exactly ${expected} element(s), observed ${observed}`;
				},
			});
		},
		visible: async (page, selector, waitOptions?: PageWaitOptions): Promise<void> => {
			const element = selectorExpression(selector);
			await expectPageCondition({
				assertion: 'page.visible',
				page,
				condition: `(() => { const el = ${element}; if (el === null) return false; if (typeof el.checkVisibility === 'function') return el.checkVisibility(); return el.getClientRects().length > 0; })()`,
				timeoutMs: waitOptions?.timeoutMs ?? defaultTimeoutMs,
				afterReload: waitOptions?.afterReload,
				describeFailure: async () => {
					const exists = await readPageState(page, `${element} !== null`);
					if (exists === false) {
						return `expected '${selector}' to be visible, but no element matched the selector`;
					}
					return `expected '${selector}' to be visible, but it stayed hidden`;
				},
			});
		},
		computedStyle: async (
			page,
			selector,
			styles,
			waitOptions?: PageWaitOptions,
		): Promise<void> => {
			const element = selectorExpression(selector);
			const checks = Object.entries(styles)
				.map(
					([property, value]) =>
						`${styleValueExpression(selector, property)} === ${JSON.stringify(value)}`,
				)
				.join(' && ');
			const actualEntries = Object.keys(styles)
				.map(
					(property) =>
						`${JSON.stringify(property)}: ${styleValueExpression(selector, property)}`,
				)
				.join(', ');
			await expectPageCondition({
				assertion: 'page.computedStyle',
				page,
				condition: `(() => { if (${element} === null) return false; return ${checks.length === 0 ? 'true' : checks}; })()`,
				timeoutMs: waitOptions?.timeoutMs ?? defaultTimeoutMs,
				afterReload: waitOptions?.afterReload,
				describeFailure: async () => {
					const actual = await readPageState(
						page,
						`(() => { if (${element} === null) return null; return { ${actualEntries} }; })()`,
					);
					if (actual === null) {
						return `expected '${selector}' to match computed styles ${JSON.stringify(styles)}, but no element matched the selector`;
					}
					return `expected '${selector}' to match computed styles ${JSON.stringify(styles)}, but the computed values were ${JSON.stringify(actual)}`;
				},
			});
		},
		outcome: async (
			page,
			expectation: PageOutcomeExpectation,
			waitOptions?: ExpectWaitOptions,
		): Promise<void> => {
			const driver = getPageDriver(page, 'expect.page.outcome');
			const timeoutMs = waitOptions?.timeoutMs ?? defaultTimeoutMs;
			const mismatches: string[] = [];
			const observed: Record<string, unknown> = {};

			// Event expectations wait (bounded) for their counts; everything
			// else compares what the page record holds afterwards.
			for (const [eventName, eventExpectation] of Object.entries(expectation.events ?? {})) {
				const atLeast = eventExpectation.atLeast ?? 1;
				const detailIncludes = eventExpectation.detailIncludes;
				if (driver.record.trackedEvents[eventName] === undefined) {
					failAssertion(
						'page.outcome',
						driver.record.environment,
						null,
						`expect.page.outcome has no tracking data for '${eventName}': call page.trackEvents(${JSON.stringify(eventName)}) before the action that fires it.`,
					);
				}
				const countExpression =
					detailIncludes === undefined
						? trackedEventCountExpression(eventName)
						: trackedEventMatchCountExpression(eventName, detailIncludes);
				try {
					await driver.page.waitForExpression(
						`${countExpression} >= ${atLeast}`,
						timeoutMs,
					);
				} catch {
					await syncTrackedEvents(driver.page, driver.record);
					const occurrences = driver.record.trackedEvents[eventName] ?? [];
					const observedCount =
						detailIncludes === undefined
							? occurrences.length
							: occurrences.filter((occurrence) =>
									trackedEventMatchesDetail(occurrence, detailIncludes),
								).length;
					const filterPart =
						detailIncludes === undefined
							? ''
							: ` with detail containing ${JSON.stringify(detailIncludes)}`;
					mismatches.push(
						`events.${eventName}: expected at least ${atLeast} event(s)${filterPart}, observed ${observedCount} within ${timeoutMs}ms`,
					);
				}
			}
			await syncTrackedEvents(driver.page, driver.record);

			if (expectation.navigations !== undefined) {
				const navigations = driver.record.navigations;
				observed.navigations = navigations.map((navigation) => navigation.url);
				if (navigations.length !== expectation.navigations) {
					const urls = navigations.map((navigation) => navigation.url).join(', ');
					mismatches.push(
						`navigations: expected ${expectation.navigations}, observed ${navigations.length}${urls === '' ? '' : ` (${urls})`}`,
					);
				}
			}
			if (expectation.consoleErrors !== undefined) {
				const consoleErrors = driver.record.consoleMessages
					.filter((message) => message.level === 'error')
					.map((message) => message.text);
				const pageErrors = driver.record.pageErrors.map((error) => error.message);
				const problems = [...consoleErrors, ...pageErrors];
				observed.consoleErrors = problems;
				if (problems.length !== expectation.consoleErrors) {
					const shown = problems.slice(0, 5).join('; ');
					mismatches.push(
						`consoleErrors: expected ${expectation.consoleErrors}, observed ${problems.length}${shown === '' ? '' : ` (${shown})`}`,
					);
				}
			}
			if (expectation.failedRequests !== undefined) {
				const failures = driver.record.failedRequests;
				observed.failedRequests = failures.map(
					(failure) =>
						`${failure.method} ${failure.url} (${failure.reason ?? 'unknown reason'})`,
				);
				if (failures.length !== expectation.failedRequests) {
					const shown = (observed.failedRequests as string[]).slice(0, 5).join('; ');
					mismatches.push(
						`failedRequests: expected ${expectation.failedRequests}, observed ${failures.length}${shown === '' ? '' : ` (${shown})`}`,
					);
				}
			}
			if (expectation.interactions !== undefined) {
				const counts: Record<string, number> = {};
				for (const interaction of driver.record.interactions) {
					counts[interaction.kind] = (counts[interaction.kind] ?? 0) + 1;
				}
				observed.interactions = counts;
				for (const [kind, expected] of Object.entries(expectation.interactions)) {
					const actual = counts[kind] ?? 0;
					if (actual !== expected) {
						mismatches.push(
							`interactions.${kind}: expected ${expected}, observed ${actual}`,
						);
					}
				}
			}
			if (expectation.openConnections !== undefined) {
				await settleLatestInteraction(driver, {
					quietMs: DEFAULT_SETTLE_QUIET_MS,
					timeoutMs,
				});
				const filter =
					typeof expectation.openConnections === 'number'
						? {}
						: expectation.openConnections;
				const open = driver.record.connections.filter(
					(connection) =>
						connection.closedAt === null &&
						connection.viteHmr !== true &&
						(filter.kind === undefined || connection.kind === filter.kind) &&
						(filter.url === undefined || connection.url.includes(filter.url)),
				);
				observed.openConnections = open.map(
					(connection) => `${connection.kind} ${connection.url}`,
				);
				const mismatch = countMismatch(expectation.openConnections, open.length);
				if (mismatch !== null) {
					const shown = (observed.openConnections as string[]).slice(0, 5).join('; ');
					mismatches.push(
						`openConnections: ${mismatch}${shown === '' ? '' : ` (${shown})`}`,
					);
				}
			}

			if (mismatches.length > 0) {
				failAssertion(
					'page.outcome',
					driver.record.environment,
					null,
					`the recorded evidence for page ${page.url} did not match the expectation:\n  - ${mismatches.join('\n  - ')}`,
					{ expected: expectation, observed },
				);
			}
			passAssertion('page.outcome', driver.record.environment, null, expectation);
		},
		clean: async (page): Promise<void> => {
			const driver = getPageDriver(page, 'expect.page.clean');
			const mismatches: string[] = [];
			const observed: Record<string, unknown> = {};

			const navigations = driver.record.navigations;
			observed.navigations = navigations.map((navigation) => navigation.url);
			if (navigations.length !== 0) {
				const urls = navigations.map((navigation) => navigation.url).join(', ');
				mismatches.push(
					`navigations: expected 0, observed ${navigations.length}${urls === '' ? '' : ` (${urls})`}`,
				);
			}

			const consoleErrors = driver.record.consoleMessages
				.filter((message) => message.level === 'error')
				.map((message) => message.text);
			const pageErrors = driver.record.pageErrors.map((error) => error.message);
			const problems = [...consoleErrors, ...pageErrors];
			observed.consoleErrors = problems;
			if (problems.length !== 0) {
				const shown = problems.slice(0, 5).join('; ');
				mismatches.push(
					`consoleErrors: expected 0, observed ${problems.length}${shown === '' ? '' : ` (${shown})`}`,
				);
			}

			const failures = driver.record.failedRequests;
			observed.failedRequests = failures.map(
				(failure) =>
					`${failure.method} ${failure.url} (${failure.reason ?? 'unknown reason'})`,
			);
			if (failures.length !== 0) {
				const shown = (observed.failedRequests as string[]).slice(0, 5).join('; ');
				mismatches.push(
					`failedRequests: expected 0, observed ${failures.length}${shown === '' ? '' : ` (${shown})`}`,
				);
			}

			if (mismatches.length > 0) {
				failAssertion(
					'page.clean',
					driver.record.environment,
					null,
					`the recorded evidence for page ${page.url} was not clean:\n  - ${mismatches.join('\n  - ')}`,
					{ expected: CLEAN_PAGE_OUTCOME, observed },
				);
			}
			passAssertion('page.clean', driver.record.environment, null, CLEAN_PAGE_OUTCOME);
		},
	};

	const selectArtifactPaths = async (
		build: BuildHandle,
		filesGlob: string | undefined,
	): Promise<string[]> => {
		if (filesGlob === undefined) {
			return build.artifacts
				.map((artifact) => artifact.path)
				.filter((artifactPath) =>
					TEXT_ARTIFACT_EXTENSIONS.some((extension) => artifactPath.endsWith(extension)),
				);
		}
		const matched = new Set(await glob([filesGlob], { cwd: root, dot: true, onlyFiles: true }));
		return build.artifacts
			.map((artifact) => artifact.path)
			.filter((artifactPath) => matched.has(artifactPath));
	};

	const expectInteraction = async (
		interaction: InteractionReceipt,
		expectation: InteractionExpectation,
		waitOptions?: InteractionWaitOptions,
	): Promise<void> => {
		const { driver } = getInteractionWindow(interaction, 'expect.interaction');
		const reaction = await settleInteraction(interaction, {
			quietMs: waitOptions?.quietMs ?? DEFAULT_SETTLE_QUIET_MS,
			timeoutMs: waitOptions?.timeoutMs ?? defaultTimeoutMs,
		});
		const mismatches = diffInteractionReaction(expectation, reaction);
		if (mismatches.length > 0) {
			failAssertion(
				'interaction',
				driver.record.environment,
				null,
				`the page's reaction to ${interaction.kind} ${interaction.id} did not match the expectation:\n  - ${mismatches.join('\n  - ')}`,
				{ expected: expectation, observed: reaction },
			);
		}
		passAssertion('interaction', driver.record.environment, null, expectation);
	};

	return {
		edit: expectEdit,
		interaction: expectInteraction,
		page: pageNamespace,
		html: {
			contains: async (html: string, fragment: string): Promise<void> => {
				if (typeof html !== 'string') {
					failAssertion(
						'html.contains',
						null,
						null,
						'expect.html.contains(html, fragment) needs HTML evidence as a string; pass the result of an environment request.',
					);
				}
				if (!html.includes(fragment)) {
					failAssertion(
						'html.contains',
						null,
						null,
						`expected the HTML evidence (${html.length} characters) to contain ${JSON.stringify(fragment)}.`,
					);
				}
				passAssertion('html.contains', null, null);
			},
		},
		response: {
			matches: async (
				response: EnvironmentResponse,
				expectation: ResponseExpectation,
			): Promise<void> => {
				const problems: string[] = [];
				if (expectation.status !== undefined && response.status !== expectation.status) {
					problems.push(`expected status ${expectation.status}, got ${response.status}`);
				}
				if (expectation.ok !== undefined && response.ok !== expectation.ok) {
					problems.push(`expected ok=${expectation.ok}, got ok=${response.ok}`);
				}
				if (
					expectation.contentType !== undefined &&
					!(response.contentType ?? '').includes(expectation.contentType.toLowerCase())
				) {
					problems.push(
						`expected content-type to include ${JSON.stringify(expectation.contentType)}, got ${JSON.stringify(response.contentType)}`,
					);
				}
				if (
					expectation.contains !== undefined &&
					!response.text.includes(expectation.contains)
				) {
					problems.push(
						`expected the body (${response.text.length} characters) to contain ${JSON.stringify(expectation.contains)}`,
					);
				}
				if (problems.length > 0) {
					failAssertion(
						'response.matches',
						response.environment,
						null,
						`response for '${response.path}' from environment '${response.environment}' did not match: ${problems.join('; ')}.`,
					);
				}
				passAssertion('response.matches', response.environment, null);
			},
		},
		build: {
			environment: async (build: BuildHandle, name: string): Promise<void> => {
				if (!build.environments.includes(name)) {
					failAssertion(
						'build.environment',
						name,
						null,
						`expected the Vite build to include environment '${name}', but it built: ${build.environments.join(', ') || '(none)'}.`,
					);
				}
				passAssertion('build.environment', name, null);
			},
			artifact: async (build: BuildHandle, artifactPath: string): Promise<void> => {
				const emitted = build.artifacts.some((artifact) => artifact.path === artifactPath);
				if (!emitted) {
					failAssertion(
						'build.artifact',
						null,
						null,
						`expected the build to emit ${artifactPath}, but it emitted: ${describeArtifactList(build)}.`,
					);
				}
				passAssertion('build.artifact', null, null);
			},
			forbids: async (
				build: BuildHandle,
				forbidden: string[],
				options?: BuildForbidsOptions,
			): Promise<void> => {
				if (forbidden.length === 0) {
					failAssertion(
						'build.forbids',
						null,
						null,
						'expect.build.forbids needs at least one forbidden string.',
					);
				}
				const scannedPaths = await selectArtifactPaths(build, options?.files);
				if (scannedPaths.length === 0) {
					failAssertion(
						'build.forbids',
						null,
						null,
						`expect.build.forbids found no text artifacts to scan${options?.files === undefined ? '' : ` matching '${options.files}'`}. Emitted artifacts: ${describeArtifactList(build)}.`,
					);
				}
				const leaks: string[] = [];
				for (const artifactPath of scannedPaths) {
					const artifact = await build.artifact(artifactPath);
					for (const value of forbidden) {
						if (artifact.text.includes(value)) {
							leaks.push(
								`${artifactPath}: ${JSON.stringify(value)} at index ${artifact.text.indexOf(value)}`,
							);
						}
					}
				}
				if (leaks.length > 0) {
					failAssertion(
						'build.forbids',
						null,
						null,
						`forbidden string(s) leaked into the build output (scanned ${scannedPaths.length} artifacts):\n  - ${leaks.join('\n  - ')}`,
						{ expected: { forbidden, files: options?.files ?? null }, observed: leaks },
					);
				}
				passAssertion('build.forbids', null, null, {
					forbidden,
					files: options?.files ?? null,
					scanned: scannedPaths.length,
				});
			},
		},
		artifact: {
			exists: async (build: BuildHandle, artifactPath: string): Promise<void> => {
				const absolutePath = resolveWithinRoot(
					root,
					artifactPath,
					`expect.artifact.exists('${artifactPath}')`,
				);
				if (!(await fileSystem.exists(absolutePath))) {
					failAssertion(
						'artifact.exists',
						null,
						null,
						`expected build output ${artifactPath} to exist on disk, but it does not. Emitted artifacts: ${describeArtifactList(build)}.`,
					);
				}
				passAssertion('artifact.exists', null, null);
			},
			text: async (
				build: BuildHandle,
				artifactPath: string,
				expectation: ArtifactTextExpectation,
			): Promise<void> => {
				let artifact: ArtifactHandle;
				try {
					artifact = await build.artifact(artifactPath);
				} catch (error) {
					failAssertion('artifact.text', null, null, errorMessage(error));
					return;
				}
				const mismatches: string[] = [];
				for (const fragment of toFragmentList(expectation.contains)) {
					if (!artifact.text.includes(fragment)) {
						mismatches.push(`missing ${JSON.stringify(fragment)}`);
					}
				}
				for (const fragment of toFragmentList(expectation.notContains)) {
					if (artifact.text.includes(fragment)) {
						mismatches.push(
							`forbidden string leaked: contains ${JSON.stringify(fragment)} at index ${artifact.text.indexOf(fragment)}`,
						);
					}
				}
				if (mismatches.length > 0) {
					failAssertion(
						'artifact.text',
						null,
						null,
						`artifact ${artifactPath} (${artifact.text.length} characters) did not match:\n  - ${mismatches.join('\n  - ')}`,
						{ expected: expectation, observed: mismatches },
					);
				}
				passAssertion('artifact.text', null, null);
			},
			json: (async (
				target: BuildHandle | ArtifactHandle,
				second: string | ArtifactJsonPredicate,
				third?: ArtifactJsonPredicate,
			): Promise<void> => {
				let artifact: ArtifactHandle;
				let predicate: ArtifactJsonPredicate;
				if (typeof second === 'string') {
					predicate = third as ArtifactJsonPredicate;
					try {
						artifact = await (target as BuildHandle).artifact(second);
					} catch (error) {
						failAssertion('artifact.json', null, null, errorMessage(error));
						return;
					}
				} else {
					artifact = target as ArtifactHandle;
					predicate = second;
				}
				let json: unknown;
				try {
					json = JSON.parse(artifact.text);
				} catch (error) {
					failAssertion(
						'artifact.json',
						null,
						null,
						`artifact ${artifact.path} is not valid JSON: ${errorMessage(error)}.`,
					);
					return;
				}
				const accepted = await predicate(json);
				if (!accepted) {
					failAssertion(
						'artifact.json',
						null,
						null,
						`custom JSON predicate rejected artifact ${artifact.path}.`,
					);
				}
				passAssertion('artifact.json', null, null);
			}) as ExpectApi['artifact']['json'],
		},
	};
}

/** Null when the actual count satisfies the expectation, else what was expected and seen. */
export function countMismatch(expectation: CountExpectation, actual: number): string | null {
	const bounds = typeof expectation === 'number' ? { exactly: expectation } : expectation;
	const failed: string[] = [];
	if (bounds.exactly !== undefined && actual !== bounds.exactly) {
		failed.push(`exactly ${bounds.exactly}`);
	}
	if (bounds.atMost !== undefined && actual > bounds.atMost) {
		failed.push(`at most ${bounds.atMost}`);
	}
	if (bounds.atLeast !== undefined && actual < bounds.atLeast) {
		failed.push(`at least ${bounds.atLeast}`);
	}
	return failed.length === 0 ? null : `expected ${failed.join(' and ')}, observed ${actual}`;
}

function listShown(entries: string[]): string {
	if (entries.length === 0) {
		return '';
	}
	const shown = entries.slice(0, 5).join('; ');
	return entries.length > 5 ? ` (${shown}; and ${entries.length - 5} more)` : ` (${shown})`;
}

function budgetMismatch(
	label: string,
	budget: { atMost: number },
	observed: number | null,
	whenMissing: string,
): string | null {
	if (observed === null) {
		return `${label}: expected at most ${budget.atMost}, but ${whenMissing}`;
	}
	return observed > budget.atMost
		? `${label}: expected at most ${budget.atMost}, observed ${observed}`
		: null;
}

export function diffInteractionReaction(
	expectation: InteractionExpectation,
	reaction: InteractionReaction,
): string[] {
	const mismatches: string[] = [];
	const describeRequest = (request: { method: string; url: string }): string =>
		`${request.method} ${request.url}`;

	if (
		expectation.documentReplaced !== undefined &&
		reaction.documentReplaced !== expectation.documentReplaced
	) {
		const loaded = reaction.navigations
			.filter((navigation) => navigation.kind === 'document')
			.map((navigation) => navigation.url);
		mismatches.push(
			`documentReplaced: expected ${expectation.documentReplaced}, observed ${reaction.documentReplaced}${listShown(loaded)}`,
		);
	}
	if (expectation.navigations !== undefined) {
		const mismatch = countMismatch(expectation.navigations, reaction.navigations.length);
		if (mismatch !== null) {
			const urls = reaction.navigations.map(
				(navigation) => `${navigation.kind} ${navigation.url}`,
			);
			mismatches.push(`navigations: ${mismatch}${listShown(urls)}`);
		}
	}
	if (expectation.requests !== undefined) {
		const entries = Array.isArray(expectation.requests)
			? expectation.requests
			: [expectation.requests];
		for (const entry of entries) {
			const filter: RequestCountExpectation = typeof entry === 'number' ? {} : entry;
			const matching = reaction.requests.filter(
				(request) =>
					(filter.url === undefined || request.url.includes(filter.url)) &&
					(filter.method === undefined ||
						request.method.toUpperCase() === filter.method.toUpperCase()),
			);
			const mismatch = countMismatch(entry, matching.length);
			if (mismatch !== null) {
				const scope = [
					filter.method === undefined ? '' : ` ${filter.method.toUpperCase()}`,
					filter.url === undefined ? '' : ` to '${filter.url}'`,
				].join('');
				mismatches.push(
					`requests${scope}: ${mismatch}${listShown(matching.map(describeRequest))}`,
				);
			}
		}
	}
	if (expectation.duplicateRequests !== undefined) {
		const mismatch = countMismatch(
			expectation.duplicateRequests,
			reaction.duplicateRequests.length,
		);
		if (mismatch !== null) {
			const duplicates = reaction.duplicateRequests.map(
				(duplicate) => `${describeRequest(duplicate)} x${duplicate.count}`,
			);
			mismatches.push(`duplicateRequests: ${mismatch}${listShown(duplicates)}`);
		}
	}
	if (expectation.layoutShift !== undefined) {
		const mismatch = budgetMismatch(
			'layoutShift',
			expectation.layoutShift,
			reaction.layoutShift,
			'',
		);
		if (mismatch !== null) {
			const sources = [...new Set(reaction.layoutShifts.flatMap((shift) => shift.sources))];
			mismatches.push(`${mismatch}${listShown(sources)}`);
		}
	}
	const paintMismatch =
		expectation.nextPaintMs === undefined
			? null
			: budgetMismatch(
					'nextPaintMs',
					expectation.nextPaintMs,
					reaction.nextPaintMs,
					'no paint after the input was observed',
				);
	if (paintMismatch !== null) {
		mismatches.push(paintMismatch);
	}
	const settleMismatch =
		expectation.settledMs === undefined
			? null
			: budgetMismatch(
					'settledMs',
					expectation.settledMs,
					reaction.settledMs,
					`the page never stayed quiet for ${reaction.quietMs}ms`,
				);
	if (settleMismatch !== null) {
		mismatches.push(settleMismatch);
	}
	if (expectation.longTasks !== undefined) {
		const mismatch = countMismatch(expectation.longTasks, reaction.longTasks.length);
		if (mismatch !== null) {
			const tasks = reaction.longTasks.map(
				(task) => `${task.durationMs}ms at +${task.atMs}ms`,
			);
			mismatches.push(`longTasks: ${mismatch}${listShown(tasks)}`);
		}
	}
	return mismatches;
}

function describeArtifactList(build: BuildHandle): string {
	if (build.artifacts.length === 0) {
		return '(no artifacts were emitted)';
	}
	const shown = build.artifacts.slice(0, 10).map((artifact) => artifact.path);
	const remaining = build.artifacts.length - shown.length;
	return remaining > 0 ? `${shown.join(', ')} and ${remaining} more` : shown.join(', ');
}
