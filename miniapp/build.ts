// Production build of the Mini App: index.html and everything it imports, into dist/ (served by Caddy).
import { rm } from 'node:fs/promises';

await rm('dist', { recursive: true, force: true });
await Bun.build({
  entrypoints: ['index.html'],
  outdir: 'dist',
  publicPath: '/',
  minify: true,
  naming: { chunk: 'assets/[name]-[hash].[ext]', asset: 'assets/[name]-[hash].[ext]' },
  define: {
    'process.env.NODE_ENV': '"production"',
    'import.meta.env.VITE_API_URL': JSON.stringify(process.env.VITE_API_URL ?? ''),
  },
});
