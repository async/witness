export type PlayerState = {
	readonly isPlaying: boolean;
	readonly toggles: number;
};

export type PlayerActions = {
	toggle(): void;
};

export function renderPlayer(state: PlayerState, actions: PlayerActions): HTMLElement {
	const root = document.createElement('section');
	root.setAttribute('data-player-root', '');
	root.setAttribute('data-playing', String(state.isPlaying));
	root.innerHTML = `
		<p data-player-status>${state.isPlaying ? 'playing' : 'paused'} after ${state.toggles} toggle(s)</p>
		<div data-play-control>
			${renderPlayButton(state)}
		</div>
	`;
	root.querySelector('[data-play-toggle]')?.addEventListener('click', actions.toggle);
	return root;
}

function renderPlayButton(state: PlayerState): string {
	const activeClass = state.isPlaying ? 'active' : '';
	const label = state.isPlaying ? 'Pause' : 'Play';
	return `<button type="button" data-play-toggle class="${activeClass}">${label}</button>`;
}
