import { box } from '@async/witness';

const WAIT = { timeoutMs: 10_000 };
const HMR_EVENT = 'witness:vite-hmr';
const PLAYER_FILE = 'src/player.ts';
const PLAY_BUTTON_CALL = '\n\t\t\t${renderPlayButton(state)}';

export const ViteHmrLifecycleEvents = box(
	{ name: 'browser vite hmr lifecycle events become page evidence', modes: ['dev'] },
	async ({ pipeline, project, browser, environment, expect }) => {
		await pipeline.dev();

		const page = await browser.visit('/');
		await page.trackEvents(HMR_EVENT);
		await environment.client.request('/src/main.ts');
		await environment.client.request('/src/message.ts');

		const change = await project.edit('src/message.ts', {
			replace: ['hello from the browser fixture', 'hello after vite hmr'],
		});

		await expect.edit(change, {
			client: { hmr: 'accepted', invalidated: ['/src/message.ts'] },
		});
		await expect.page.text(page, '#message', 'hello after vite hmr', WAIT);
		await expect.page.outcome(
			page,
			{
				navigations: 0,
				events: {
					[HMR_EVENT]: { atLeast: 1, detailIncludes: '"event":"vite:beforeUpdate"' },
				},
			},
			WAIT,
		);
		await expect.page.outcome(
			page,
			{
				events: {
					[HMR_EVENT]: { atLeast: 1, detailIncludes: '"event":"vite:afterUpdate"' },
				},
			},
			WAIT,
		);
		await expect.page.clean(page);
	},
);

export default box(
	{ name: 'browser csr hmr preserves parent state through child removal', modes: ['dev'] },
	async ({ pipeline, project, browser, environment, expect }) => {
		await pipeline.dev();

		const page = await browser.visit('/');
		await page.trackEvents(HMR_EVENT);
		await environment.client.request('/src/main.ts');
		await environment.client.request('/src/player.ts');
		await expect.page.count(page, '[data-player-root]', 1, WAIT);
		await expect.page.count(page, '[data-play-control]', 1, WAIT);
		await expect.page.count(page, '[data-play-toggle]', 1, WAIT);

		await page.click('[data-play-toggle]', WAIT);
		await expect.page.attribute(page, '[data-player-root]', 'data-playing', 'true', WAIT);
		await expect.page.text(page, '[data-player-status]', 'playing after 1 toggle(s)', WAIT);
		await expect.page.attribute(page, '[data-play-toggle]', 'class', 'active', WAIT);

		const remove = await project.edit(PLAYER_FILE, (code) =>
			code.replace(PLAY_BUTTON_CALL, ''),
		);
		await expect.edit(remove, { client: { hmr: 'accepted' } }, WAIT);
		await expect.page.count(page, '[data-player-root]', 1, WAIT);
		await expect.page.count(page, '[data-play-control]', 1, WAIT);
		await expect.page.count(page, '[data-play-toggle]', 0, WAIT);
		await expect.page.attribute(page, '[data-player-root]', 'data-playing', 'true', WAIT);
		await expect.page.text(page, '[data-player-status]', 'playing after 1 toggle(s)', WAIT);
		await expect.page.clean(page);

		const restore = await project.edit(PLAYER_FILE, (code) =>
			code.replace('\n\t\t</div>', `${PLAY_BUTTON_CALL}\n\t\t</div>`),
		);
		await expect.edit(restore, { client: { hmr: 'accepted' } }, WAIT);
		await expect.page.count(page, '[data-player-root]', 1, WAIT);
		await expect.page.count(page, '[data-play-control]', 1, WAIT);
		await expect.page.count(page, '[data-play-toggle]', 1, WAIT);
		await expect.page.attribute(page, '[data-player-root]', 'data-playing', 'true', WAIT);
		await expect.page.attribute(page, '[data-play-toggle]', 'class', 'active', WAIT);
		await expect.page.text(page, '[data-play-toggle]', 'Pause', WAIT);

		await page.click('[data-play-toggle]', WAIT);
		await expect.page.attribute(page, '[data-player-root]', 'data-playing', 'false', WAIT);
		await expect.page.text(page, '[data-player-status]', 'paused after 2 toggle(s)', WAIT);
		await expect.page.text(page, '[data-play-toggle]', 'Play', WAIT);
		await expect.page.outcome(
			page,
			{
				navigations: 0,
				events: {
					[HMR_EVENT]: { atLeast: 2, detailIncludes: '"event":"vite:beforeUpdate"' },
				},
			},
			WAIT,
		);
		await expect.page.clean(page);
	},
);
