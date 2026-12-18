/**
 * Bounds on a box run: a box that never settles, or a teardown step that
 * hangs, fails loudly with where it stopped instead of holding the run until
 * the CI job is cancelled.
 */
import type { TimelineEvent } from './receipt.ts';

export const DEFAULT_BOX_TIMEOUT_MS = 240_000;
export const DEFAULT_TEARDOWN_STEP_TIMEOUT_MS = 30_000;
export const BOX_TIMEOUT_ENV = 'WITNESS_BOX_TIMEOUT_MS';

type HostHandle = {
	constructor?: { name?: string };
	remoteAddress?: string;
	remotePort?: number;
	localAddress?: string;
	localPort?: number;
	address?(): unknown;
	pid?: number;
	spawnfile?: string;
};

type HostProcessLike = {
	env?: Record<string, string | undefined>;
	_getActiveHandles?(): HostHandle[];
	_getActiveRequests?(): unknown[];
};

function hostProcess(): HostProcessLike | undefined {
	return (globalThis as { process?: HostProcessLike }).process;
}

/** The explicit option, else a positive `WITNESS_BOX_TIMEOUT_MS`, else the default. */
export function resolveBoxTimeoutMs(explicit: number | undefined): number {
	if (explicit !== undefined) {
		return explicit;
	}
	const configured = Number(hostProcess()?.env?.[BOX_TIMEOUT_ENV]);
	return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_BOX_TIMEOUT_MS;
}

/** Sockets, servers and child processes keeping the host alive; Node only, else "unknown". */
export function describeOpenHandles(): string {
	const host = hostProcess();
	if (host?._getActiveHandles === undefined) {
		return 'unknown on this runtime';
	}
	const described = host._getActiveHandles().map((handle) => {
		const name = handle?.constructor?.name ?? typeof handle;
		if (name === 'Socket' || name === 'TLSSocket') {
			return `${name}(${handle.remoteAddress ?? handle.localAddress ?? '?'}:${handle.remotePort ?? handle.localPort ?? '?'})`;
		}
		if (name === 'Server') {
			return `Server(${JSON.stringify(handle.address?.() ?? null)})`;
		}
		if (name === 'ChildProcess') {
			return `ChildProcess(pid ${handle.pid} ${handle.spawnfile ?? ''})`;
		}
		return name;
	});
	return `${described.join(', ') || 'none'}; pending requests: ${host._getActiveRequests?.().length ?? '?'}`;
}

export function boxStallReport(
	boxName: string,
	timeline: readonly TimelineEvent[],
	what: string,
): string {
	const last = timeline.at(-1);
	const lastStep =
		last === undefined
			? '(no step recorded)'
			: `${last.type} ${JSON.stringify(
					Object.fromEntries(
						Object.entries(last).filter(
							([key]) => key !== 'seq' && key !== 'at' && key !== 'type',
						),
					),
				)}`;
	return `witness: box "${boxName}" ${what}. Last step: ${lastStep}. Open handles: ${describeOpenHandles()}`;
}

/**
 * Runs one teardown step, waiting at most `timeoutMs`. A step that throws is
 * finished; a step still pending at the bound is reported through `onStall`
 * and left behind so the next step can run.
 */
export async function boundedTeardownStep(
	work: () => Promise<unknown>,
	timeoutMs: number,
	onStall: () => void,
): Promise<'finished' | 'stalled'> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const outcome = await Promise.race([
		Promise.resolve()
			.then(work)
			.then(
				() => 'finished' as const,
				() => 'finished' as const,
			),
		new Promise<'stalled'>((resolve) => {
			timer = setTimeout(() => resolve('stalled'), timeoutMs);
		}),
	]);
	clearTimeout(timer);
	if (outcome === 'stalled') {
		onStall();
	}
	return outcome;
}
