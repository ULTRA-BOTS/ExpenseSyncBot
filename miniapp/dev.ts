// Development server with hot reload. Listens on localhost only.
import index from './index.html';

const server = Bun.serve({ hostname: 'localhost', port: 5173, development: true, routes: { '/*': index } });
console.log(server.url.href);
