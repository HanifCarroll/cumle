// Copies public/ to dist/, bundles the client, and gives the script and stylesheet content-hashed names so they can be cached for good.
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });
cpSync('public', 'dist', { recursive: true });
const r = await Bun.build({ entrypoints: ['src/client/app.ts'], outdir: 'dist', naming: 'app.js', minify: true, target: 'browser' });
if (!r.success) { console.error(r.logs); process.exit(1); }
const css = await Bun.build({ entrypoints: ['public/style.css'], outdir: 'dist', naming: 'style.css', minify: true });
if (!css.success) { console.error(css.logs); process.exit(1); }

let html = readFileSync('dist/index.html', 'utf8');
for (const [file, ext] of [['app.js', 'js'], ['style.css', 'css']]) {
  const hash = new Bun.CryptoHasher('sha256').update(readFileSync(`dist/${file}`)).digest('hex').slice(0, 12);
  const name = `${file.slice(0, -ext.length - 1)}.${hash}.${ext}`;
  renameSync(`dist/${file}`, `dist/${name}`);
  if (!html.includes(`"/${file}"`)) throw new Error(`index.html does not reference /${file}`);
  html = html.replace(`"/${file}"`, `"/${name}"`);
}
writeFileSync('dist/index.html', html);
console.log('built dist/');
