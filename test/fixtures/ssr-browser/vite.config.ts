// This config intentionally avoids importing 'vite' so the fixture can be
// copied to a temp directory (with no node_modules) and still load.

const ssrBrowserHtmlPlugin = {
	name: 'fixture:ssr-browser-html',
	configureServer(server) {
		server.middlewares.use(async (request, response, next) => {
			if (request.method !== 'GET' || request.url?.split('?')[0] !== '/') {
				next();
				return;
			}
			try {
				const entry = await server.ssrLoadModule('/src/entry-server.ts');
				const html = await entry.render();
				const transformed = await server.transformIndexHtml(request.url, html);
				response.statusCode = 200;
				response.setHeader('content-type', 'text/html; charset=utf-8');
				response.end(transformed);
			} catch (error) {
				next(error);
			}
		});
	},
};

export default {
	plugins: [ssrBrowserHtmlPlugin],
	environments: {
		client: {},
		ssr: {},
	},
};
