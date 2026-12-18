// Each control produces one kind of reaction a box can assert with
// expect.interaction: requests, duplicate requests, in-page navigation, a
// long task, a leaked event stream, persisted state, or a layout shift. The
// #status text reflects every outcome so waits stay event-driven.
const status = document.querySelector<HTMLElement>('#status')!;
const STORAGE_KEY = 'witness-status';

status.textContent = localStorage.getItem(STORAGE_KEY) ?? 'idle';

function on(selector: string, handler: () => void | Promise<void>): void {
	document.querySelector(selector)?.addEventListener('click', () => {
		void handler();
	});
}

on('#save', async () => {
	await fetch('/api/save', { method: 'POST' });
	status.textContent = 'saved';
});

on('#save-twice', async () => {
	await Promise.all([fetch('/api/jobs'), fetch('/api/jobs')]);
	status.textContent = 'saved twice';
});

on('#push-nav', () => {
	history.pushState({}, '', '/reactions.html?step=2');
	status.textContent = 'step 2';
});

on('#slow-work', () => {
	const until = performance.now() + 150;
	while (performance.now() < until) {
		// Busy main thread: a long task the receipt must report.
	}
	status.textContent = 'worked';
});

let openedStreams = 0;
on('#open-stream', () => {
	// Deliberately leaky: every press opens another stream and keeps the old one.
	new EventSource('/api/events');
	openedStreams += 1;
	status.textContent = `streams ${openedStreams}`;
});

on('#persist', () => {
	localStorage.setItem(STORAGE_KEY, 'persisted');
	status.textContent = 'persisted';
});

on('#shift', () => {
	const banner = document.createElement('div');
	banner.id = 'banner';
	banner.textContent = 'banner';
	document.querySelector('#banner-slot')?.append(banner);
	status.textContent = 'banner shown';
});
