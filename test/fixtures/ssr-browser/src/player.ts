export type PlayerState = {
	readonly isPlaying: boolean;
	readonly toggles: number;
};

export type PlayerActions = {
	toggle(): void;
};

export function renderPlayerHtml(state: PlayerState): string {
	return `
	<section data-player-root data-playing="${state.isPlaying}">
		<p data-player-status>${state.isPlaying ? 'playing' : 'paused'} after ${state.toggles} toggle(s)</p>
		<div data-play-control>
			${renderPlayButton(state)}
		</div>
	</section>
`;
}

export function mountPlayer(host: HTMLElement, state: PlayerState, actions: PlayerActions): void {
	host.dataset.playing = String(state.isPlaying);
	host.dataset.toggles = String(state.toggles);
	host.innerHTML = renderPlayerHtml(state);
	host.querySelector('[data-play-toggle]')?.addEventListener('click', actions.toggle);
}

function renderPlayButton(state: PlayerState): string {
	const activeClass = state.isPlaying ? 'active' : '';
	const label = state.isPlaying ? 'Pause' : 'Play';
	return `<button type="button" data-play-toggle class="${activeClass}">${label}</button>`;
}
