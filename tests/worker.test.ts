import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { Miniflare } from 'miniflare';
import { readdirSync, readFileSync } from 'node:fs';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import app from '../src/index';

// Synthetic sentences only.
let mf: Miniflare, db: D1Database;
const assets = { fetch: async () => new Response('shell', { headers: { 'Content-Type': 'text/html' } }) } as unknown as Fetcher;
const local = () => ({ DB: db, ASSETS: assets, DEV_ALLOW_INSECURE: 'true' });
const call = (path: string, init: RequestInit = {}, env: object = local(), base = 'http://localhost') => app.request(base + path, init, env);
const post = (body: unknown) => call('/api/review', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });

const rows = [
  [1, 'Su istiyorum.', 'water want-I.', 'I want water.', 'A1', 'statement', 2, [3]],
  [2, 'Nereye gidiyorsun?', 'where-to going-you?', 'Where are you going?', 'A1', 'question', 2, [3, 70]],
  [3, 'Gelince haber ver.', 'come-when news give.', 'Let me know when you get here.', 'B1', 'imperative', 3, [70]],
  [4, 'Ha.', 'huh.', 'Huh.', 'A1', 'interjection', 1, [70]],
  [5, 'Bugün markete gidip ekmek, süt ve biraz peynir aldım sonra eve döndüm.', 'today market-to go-and bread, milk and some cheese bought-I then home-to returned-I.', 'Today I went to the market, bought bread, milk, and some cheese, then went home.', 'A2', 'statement', 12, [3]],
] as const;

beforeAll(async () => {
  mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("")}}', compatibilityDate: '2026-07-30', d1Databases: ['DB'] });
  db = (await mf.getD1Database('DB')) as unknown as D1Database;
  // Migrations run as wrangler runs them: whole files, so trigger bodies (which contain semicolons) stay intact.
  for (const f of readdirSync('migrations').sort()) await db.exec(readFileSync(`migrations/${f}`, 'utf8').replace(/--.*$/gm, '').replace(/\s*\n\s*/g, ' '));
});
afterAll(() => mf.dispose());
beforeEach(async () => {
  await db.batch([db.prepare('DELETE FROM sentences'), db.prepare('DELETE FROM reviews'), db.prepare('DELETE FROM meta')]);
  await db.batch(rows.map(([id, tr, lit, col, level, type, words, eps]) =>
    db.prepare('INSERT INTO sentences (id, tr, literal, colloquial, level, type, words, n_occ, eps, occ) VALUES (?,?,?,?,?,?,?,?,?,?)').bind(id, tr, lit, col, level, type, words, eps.length, JSON.stringify(eps), JSON.stringify(eps.map(e => [e, 1000, 2000])))));
  await db.prepare("INSERT INTO meta VALUES ('levels', ?), ('total', '5'), ('episodes', '[[3,3],[70,3]]')").bind(JSON.stringify({ A1: 3, A2: 1, B1: 1 })).run();
});

describe('auth fails closed', () => {
  const ui = 'https://cumle.hanifcarroll.com';
  it('rejects unknown hosts', async () => expect((await call('/', {}, local(), 'https://evil.example')).status).toBe(404));
  it('returns 403 for API and assets when Access config is missing, even with the dev flag', async () => {
    for (const path of ['/', '/app.js', '/api/meta', '/api/cards']) expect((await call(path, {}, local(), ui)).status).toBe(403);
    expect((await call('/', {}, { DB: db, ASSETS: assets, ACCESS_TEAM_DOMAIN: 'x.cloudflareaccess.com', ACCESS_AUD: '' }, ui)).status).toBe(403);
  });
  it('verifies the Access JWT signature, audience, issuer, and expiry', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' };
    const spy = spyOn(globalThis, 'fetch').mockImplementation((async () => Response.json({ keys: [jwk] })) as any);
    const env = { DB: db, ASSETS: assets, ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com', ACCESS_AUD: 'aud1' };
    const sign = (aud = 'aud1', iss = 'https://team.cloudflareaccess.com', exp = '1h') => new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(iss).setAudience(aud).setExpirationTime(exp).sign(privateKey);
    try {
      expect((await call('/api/meta', { headers: { 'Cf-Access-Jwt-Assertion': await sign() } }, env, ui)).status).toBe(200);
      expect((await call('/', { headers: { Cookie: `CF_Authorization=${await sign()}` } }, env, ui)).status).toBe(200);
      for (const bad of [await sign('other'), await sign('aud1', 'https://evil.cloudflareaccess.com'), await sign('aud1', undefined, '-1m'), 'garbage'])
        expect((await call('/api/meta', { headers: { 'Cf-Access-Jwt-Assertion': bad } }, env, ui)).status).toBe(403);
    } finally { spy.mockRestore(); }
  });
  it('rejects cross-origin writes', async () => {
    const r = await call('/api/review', { method: 'POST', body: '{"id":1,"result":"known"}', headers: { Origin: 'https://evil.example' } });
    expect(r.status).toBe(403);
  });
});

describe('cards', () => {
  const cards = async (q: string) => (await (await call('/api/cards?' + q)).json() as any).cards.map((c: any) => c.id);
  it('filters by level, type, episode, and length', async () => {
    expect(await cards('levels=A1')).toEqual([1, 2, 4]);
    expect(await cards('levels=A1&types=question')).toEqual([2]);
    expect(await cards('ep=70')).toEqual([2, 3, 4]);
    expect(await cards('len=long')).toEqual([5]);
    expect(await cards('levels=A1,B1&len=short&ep=70')).toEqual([2, 3, 4]);
  });
  it('returns full card fields', async () => {
    const r = await (await call('/api/cards?levels=B1')).json() as any;
    expect(r.cards[0]).toEqual({ id: 3, tr: 'Gelince haber ver.', literal: 'come-when news give.', colloquial: 'Let me know when you get here.', level: 'B1', type: 'imperative', words: 3, n_occ: 1, eps: [70], occ: [[70, 1000, 2000]], breakdown: null, review: null });
  });
  it('rejects invalid filters', async () => {
    for (const q of ['levels=Z9', 'types=poem', 'ep=abc', 'len=huge']) expect((await call('/api/cards?' + q)).status).toBe(400);
  });
  it('puts due reviews first and hides reviews not yet due', async () => {
    await post({ id: 4, result: 'again' });
    await post({ id: 1, result: 'known' });
    expect(await cards('levels=A1')).toEqual([2]);
    await db.prepare('UPDATE reviews SET due = 0 WHERE id = 4').run();
    const r = await (await call('/api/cards?levels=A1')).json() as any;
    expect(r.cards.map((c: any) => c.id)).toEqual([4, 2]);
    expect(r.due).toBe(1);
    expect(r.cards[0].review).toMatchObject({ interval: 0, reps: 0 });
  });
});

describe('review scheduling', () => {
  it('grows the interval 1 → 2.5 → 6.25 days and resets on again', async () => {
    const intervals = [];
    for (const result of ['known', 'known', 'known', 'again', 'known']) intervals.push(((await (await post({ id: 2, result })).json()) as any).interval);
    expect(intervals).toEqual([1, 2.5, 6.25, 0, 1]);
    const row = await db.prepare('SELECT reps, lapses FROM reviews WHERE id = 2').first();
    expect(row).toEqual({ reps: 4, lapses: 1 });
  });
  it('makes again due in about a minute', async () => {
    const before = Date.now();
    const r = await (await post({ id: 1, result: 'again' })).json() as any;
    expect(r.due - before).toBeGreaterThanOrEqual(59_000);
    expect(r.due - before).toBeLessThan(65_000);
  });
  it('rejects unknown ids and bad bodies', async () => {
    expect((await post({ id: 999, result: 'known' })).status).toBe(404);
    expect((await post({ id: 1, result: 'maybe' })).status).toBe(400);
    expect((await post({ id: '1', result: 'known' })).status).toBe(400);
    expect((await call('/api/review', { method: 'POST', body: '{not json' })).status).toBe(400);
  });
});

describe('meta', () => {
  it('reports counts and review totals', async () => {
    await post({ id: 1, result: 'again' });
    const m = await (await call('/api/meta')).json() as any;
    expect(m).toMatchObject({ total: 5, levels: { A1: 3, A2: 1, B1: 1 }, episodes: [[3, 3], [70, 3]], reviewed: 1, due: 0 });
  });
});
