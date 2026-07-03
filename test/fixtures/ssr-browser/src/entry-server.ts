type InitialPlayerState = {
	readonly isPlaying: boolean;
	readonly toggles: number;
};

export function render(): string {
	const initialState: InitialPlayerState = { isPlaying: false, toggles: 0 };
	return `<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<title>Witness SSR browser HMR fixture</title>
	</head>
	<body>
		<h1>SSR Browser HMR</h1>
		<div
			id="ssr-player-host"
			data-ssr-rendered="true"
			data-playing="${initialState.isPlaying}"
			data-toggles="${initialState.toggles}"
		>${renderInitialPlayerHtml(initialState)}</div>
		<script type="module" src="/src/main.ts"></script>
	</body>
</html>`;
}

function renderInitialPlayerHtml(state: InitialPlayerState): string {
	const activeClass = state.isPlaying ? 'active' : '';
	const label = state.isPlaying ? 'Pause' : 'Play';
	return `
	<section data-player-root data-playing="${state.isPlaying}">
		<p data-player-status>${state.isPlaying ? 'playing' : 'paused'} after ${state.toggles} toggle(s)</p>
		<div data-play-control>
			<button type="button" data-play-toggle class="${activeClass}">${label}</button>
		</div>
	</section>
`;
}
