// This config intentionally avoids importing 'vite' so the fixture can be
// copied to a temp directory (with no node_modules) and still load.
type FixtureResponse = {
	statusCode: number;
	setHeader(name: string, value: string): void;
	write(chunk: string): void;
	end(body?: string): void;
};
type FixtureRequest = { url?: string; on(event: 'close', listener: () => void): void };
type FixtureServer = {
	middlewares: {
		use(handler: (req: FixtureRequest, res: FixtureResponse, next: () => void) => void): void;
	};
};

// Small API for the reactions page: JSON replies, a slow reply, and an event
// stream that stays open until the page closes it.
const reactionsApi = {
	name: 'witness-fixture-reactions-api',
	configureServer(server: FixtureServer) {
		server.middlewares.use((req, res, next) => {
			const path = (req.url ?? '').split('?')[0];
			if (path === '/api/save' || path === '/api/jobs' || path === '/api/user') {
				res.setHeader('content-type', 'application/json');
				res.end(JSON.stringify({ ok: true, path }));
				return;
			}
			if (path === '/api/slow') {
				setTimeout(() => {
					res.setHeader('content-type', 'application/json');
					res.end(JSON.stringify({ ok: true, path }));
				}, 300);
				return;
			}
			if (path === '/api/events') {
				res.statusCode = 200;
				res.setHeader('content-type', 'text/event-stream');
				res.setHeader('cache-control', 'no-cache');
				res.write('data: ready\n\n');
				req.on('close', () => res.end());
				return;
			}
			next();
		});
	},
};

export default {
	plugins: [reactionsApi],
	environments: {
		client: {
			build: {
				outDir: 'dist/client',
				manifest: true,
			},
		},
	},
};
