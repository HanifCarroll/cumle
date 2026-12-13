// Cloudflare Worker entry point: verifies host and Cloudflare Access JWTs, enforces CSP, and routes /api, /media, and static assets.
import { Hono } from 'hono';
import { accessAllowed, isLocal } from './worker/auth';
import { api } from './worker/api';
import { media } from './worker/media';
import type { AppEnv } from './worker/env';

const DEFAULT_HOST = 'cumle.hanifcarroll.com';
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const app = new Hono<AppEnv>();
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  const allowedHost = c.env.APP_HOST || DEFAULT_HOST;
  if (url.hostname !== allowedHost && !isLocal(url.hostname)) return c.notFound();
  if (!(await accessAllowed(c.req.raw, c.env))) return c.json({ error: 'access_required' }, 403);
  if (!['GET', 'HEAD'].includes(c.req.method) && c.req.header('Origin') && c.req.header('Origin') !== url.origin) return c.json({ error: 'invalid_origin' }, 403);
  const maxBody = url.pathname === '/api/chat' ? 64_000 : 10_000;
  if (Number(c.req.header('Content-Length') ?? 0) > maxBody) return c.json({ error: 'body_too_large' }, 413);
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
});
app.use('/api/*', async (c, next) => { await next(); c.header('Cache-Control', 'private, no-store'); });
app.route('/api', api);
app.all('/api/*', c => c.json({ error: 'not_found' }, 404));
app.route('/media', media);
app.get('*', async c => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const headers = new Headers(res.headers);
  // scripts/build.ts puts a content hash in these names, so the browser never needs to ask for them again.
  const hashed = res.ok && /\.[0-9a-f]{12}\.(js|css)$/.test(new URL(c.req.url).pathname);
  headers.set('Cache-Control', hashed ? 'private, max-age=31536000, immutable' : 'private, no-cache');
  headers.set('Content-Security-Policy', CSP);
  return new Response(res.body, { status: res.status, headers });
});
export default app;
