// Development server with hot reload. Listens on localhost only.
import index from './index.html';

const server = Bun.serve({ hostname: 'localhost', port: 5173, development: true, routes: { '/*': index } });
process.stdout.write(`${server.url.href}\n`);
