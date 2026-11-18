import { expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import app from '../src/index';

it('the build hashes the script and stylesheet names, and only those are cached for good', async () => {
  expect(Bun.spawnSync(['bun', 'scripts/build.ts']).exitCode).toBe(0);
  const files = readdirSync('dist'), html = readFileSync('dist/index.html', 'utf8');
  const hashed = files.filter(f => /^(app|style)\.[0-9a-f]{12}\.(js|css)$/.test(f));
  expect(hashed).toHaveLength(2);
  for (const f of hashed) expect(html).toContain(`"/${f}"`);
  expect(files).not.toContain('app.js');

  const env = { ASSETS: { fetch: async (r: Request) => new Response('x', { status: new URL(r.url).pathname.includes('missing') ? 404 : 200 }) }, DEV_ALLOW_INSECURE: 'true' };
  const cache = async (path: string) => (await app.request('http://localhost' + path, {}, env)).headers.get('Cache-Control');
  expect(await cache('/' + hashed[0])).toBe('private, max-age=31536000, immutable');
  expect(await cache('/')).toBe('private, no-cache');
  expect(await cache('/icon.svg')).toBe('private, no-cache');
  expect(await cache('/missing.0123456789ab.js')).toBe('private, no-cache');
});
