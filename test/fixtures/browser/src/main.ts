import { message } from './message';
import { renderPlayer } from './player';
import type { PlayerState } from './player';

function renderMessage(value: string): void {
	const target = document.querySelector('#message');
	if (target) {
		target.textContent = value;
	}
}

renderMessage(message);

// `?events=1` lets a box prove that tracked custom DOM events become receipt
// evidence: the page dispatches `fixture:ping` on a steady interval so an
// event-driven wait for "at least N events" always settles.
if (location.search.includes('events=1')) {
	let tick = 0;
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	setInterval(() => {
		tick += 1;
		document.dispatchEvent(new CustomEvent('fixture:ping', { detail: { tick } }));
		// A deliberately gnarly detail — DOM node plus circular reference — the
		// way real frameworks decorate events (qwik's qsymbol carries the target
		// element). Tracked-event evidence must survive serialization instead of
		// degrading to '[object Object]'.
		document.dispatchEvent(
			new CustomEvent('fixture:gnarly', {
				detail: {
					label: tick % 2 === 0 ? 'even' : 'odd',
					tick,
					node: document.querySelector('#counter'),
					circular,
				},
			}),
		);
	}, 100);
}

// The counter button lets boxes prove page.click interactions plus the
// attribute and body-text assertions: clicking flips data-idle off, records
// the click count in data-clicks, and rewrites the button text.
const counter = document.querySelector('#counter');
if (counter) {
	let clicks = 0;
	counter.addEventListener('click', () => {
		clicks += 1;
		counter.textContent = `clicked ${clicks} times`;
		counter.removeAttribute('data-idle');
		counter.setAttribute('data-clicks', String(clicks));
	});
}

// The text field, password field, and hover target let boxes prove the
// type/hover/press interaction verbs through attribute-reflected state, so
// every assertion stays event-driven (expect.page.attribute), never a sleep.
// data-keydowns proves real key events fired (Input.insertText would not).
for (const field of document.querySelectorAll<HTMLInputElement>('#field, #secret')) {
	let keydowns = 0;
	field.addEventListener('input', () => {
		field.setAttribute('data-typed', field.value);
	});
	field.addEventListener('keydown', (event) => {
		keydowns += 1;
		field.setAttribute('data-keydowns', String(keydowns));
		const modifiers = [
			event.metaKey ? 'Meta' : '',
			event.ctrlKey ? 'Control' : '',
			event.altKey ? 'Alt' : '',
			event.shiftKey ? 'Shift' : '',
		]
			.filter((name) => name !== '')
			.join('+');
		field.setAttribute(
			'data-last-key',
			modifiers === '' ? event.key : `${modifiers}+${event.key}`,
		);
	});
}

const hoverTarget = document.querySelector('#hover-target');
if (hoverTarget) {
	hoverTarget.addEventListener('mouseenter', () => {
		hoverTarget.setAttribute('data-hovered', 'true');
	});
	hoverTarget.addEventListener('mouseleave', () => {
		hoverTarget.removeAttribute('data-hovered');
	});
}

// Pointer-event drag surface (not native HTML5 drag-and-drop, which synthetic
// mouse events cannot drive): data-moves proves intermediate moves happened,
// data-dropped proves the release landed inside the drop zone.
const dragSource = document.querySelector('#drag-source');
const dropZone = document.querySelector('#drop-zone');
if (dragSource && dropZone) {
	let dragging = false;
	let moves = 0;
	dragSource.addEventListener('mousedown', () => {
		dragging = true;
		moves = 0;
		dragSource.setAttribute('data-dragging', 'true');
	});
	document.addEventListener('mousemove', () => {
		if (!dragging) {
			return;
		}
		moves += 1;
		dragSource.setAttribute('data-moves', String(moves));
	});
	document.addEventListener('mouseup', (event) => {
		if (!dragging) {
			return;
		}
		dragging = false;
		dragSource.removeAttribute('data-dragging');
		const rect = dropZone.getBoundingClientRect();
		const inside =
			event.clientX >= rect.left &&
			event.clientX <= rect.right &&
			event.clientY >= rect.top &&
			event.clientY <= rect.bottom;
		if (inside) {
			dropZone.setAttribute('data-dropped', 'true');
		}
	});
}

// The scroller reflects its scroll position into an attribute so scroll-verb
// assertions stay event-driven.
const scroller = document.querySelector('#scroller');
if (scroller) {
	scroller.addEventListener('scroll', () => {
		scroller.setAttribute('data-scroll-top', String(Math.round(scroller.scrollTop)));
	});
}

const playerHost = document.createElement('div');
playerHost.setAttribute('data-player-host', '');
document.body.append(playerHost);

const playerState: PlayerState = {
	isPlaying: false,
	toggles: 0,
};

const playerActions = {
	toggle() {
		playerState.isPlaying = !playerState.isPlaying;
		playerState.toggles += 1;
		renderCurrentPlayer();
	},
};

const playerBridge = {
	renderPlayer,
	render: renderCurrentPlayer,
};

function renderCurrentPlayer(): void {
	playerHost.replaceChildren(playerBridge.renderPlayer(playerState, playerActions));
}

(globalThis as { __witnessPlayerFixture?: typeof playerBridge }).__witnessPlayerFixture =
	playerBridge;

renderCurrentPlayer();

if (import.meta.hot) {
	import.meta.hot.accept('./message', (updated) => {
		if (updated) {
			renderMessage(updated.message as string);
		}
	});
	import.meta.hot.accept('./player', (updated) => {
		if (updated) {
			playerBridge.renderPlayer = updated.renderPlayer;
			renderCurrentPlayer();
		}
	});
}

// `?boom=1` is the canonical contested page: the box's assertions pass while
// the page throws an uncaught error and a network request fails, so the
// client and driver witnesses must contradict a passing box. The data-*
// settle flags let a box wait (event-driven) until both pieces of evidence
// exist before asserting.
if (location.search.includes('boom=1')) {
	// Port 9 (discard) is rejected as ERR_UNSAFE_PORT — a deterministic failed
	// network request without any external dependency.
	fetch('http://127.0.0.1:9/boom-missing-resource').catch(() => {
		document.body.setAttribute('data-boom-request-settled', 'true');
	});
	window.addEventListener('error', () => {
		document.body.setAttribute('data-boom-thrown', 'true');
	});
	setTimeout(() => {
		throw new Error('boom from the fixture');
	}, 0);
}

// `?noise=1` lets a box prove that console errors and failed network
// requests become receipt evidence without failing the happy-path boxes.
if (location.search.includes('noise=1')) {
	console.error('intentional console noise');
	// Port 9 (discard) is rejected by the browser as ERR_UNSAFE_PORT, which is
	// a deterministic failed network request without any external dependency.
	// The data-noise-settled flag lets a box wait (event-driven) until the
	// request has been rejected before asserting on failed-request evidence.
	fetch('http://127.0.0.1:9/unreachable').catch(() => {
		document.body.setAttribute('data-noise-settled', 'true');
	});
}
