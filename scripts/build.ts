// Copies public/ to dist/ and bundles the client.
import { cpSync, mkdirSync, rmSync } from 'node:fs';
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });
cpSync('public', 'dist', { recursive: true });
const r = await Bun.build({ entrypoints: ['src/client.ts'], outdir: 'dist', naming: 'app.js', minify: true, target: 'browser' });
if (!r.success) { console.error(r.logs); process.exit(1); }
console.log('built dist/');
