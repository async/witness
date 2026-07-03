import { mountPlayer } from './player';
import type { PlayerActions, PlayerState } from './player';

const playerHost = document.querySelector<HTMLElement>('#ssr-player-host');
if (!playerHost) {
	throw new Error('SSR player host was not rendered.');
}

const playerState: PlayerState = {
	isPlaying: playerHost.dataset.playing === 'true',
	toggles: Number(playerHost.dataset.toggles ?? 0),
};

const playerActions: PlayerActions = {
	toggle() {
		playerState.isPlaying = !playerState.isPlaying;
		playerState.toggles += 1;
		renderCurrentPlayer();
	},
};

const playerBridge = {
	mountPlayer,
	render: renderCurrentPlayer,
};

function renderCurrentPlayer(): void {
	playerBridge.mountPlayer(playerHost, playerState, playerActions);
}

(globalThis as { __witnessSsrPlayerFixture?: typeof playerBridge }).__witnessSsrPlayerFixture =
	playerBridge;

renderCurrentPlayer();

if (import.meta.hot) {
	import.meta.hot.accept('./player', (updated) => {
		if (updated) {
			playerBridge.mountPlayer = updated.mountPlayer;
			renderCurrentPlayer();
		}
	});
}
