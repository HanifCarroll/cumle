import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { Miniflare } from 'miniflare';
import { readdirSync, readFileSync } from 'node:fs';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import app from '../src/index';
import { parseMp4AudioIndex } from '../src/worker/mp4-clip';
import { buildSyntheticM4a } from './mp4-clip.test';
import { updateBreakdown, upsertSentences } from '../pipeline/sql';

// Synthetic sentences only.
let mf: Miniflare, db: D1Database, media: R2Bucket;
const assets = { fetch: async () => new Response('shell', { headers: { 'Content-Type': 'text/html' } }) } as unknown as Fetcher;
const local = () => ({ DB: db, ASSETS: assets, MEDIA: media, DEV_ALLOW_INSECURE: 'true' });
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
  mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("")}}', compatibilityDate: '2026-07-30', d1Databases: ['DB'], r2Buckets: ['MEDIA'] });
  db = (await mf.getD1Database('DB')) as unknown as D1Database;
  media = (await mf.getR2Bucket('MEDIA')) as unknown as R2Bucket;
  // Migrations run as wrangler runs them: whole files, so trigger bodies (which contain semicolons) stay intact.
  for (const f of readdirSync('migrations').sort()) await db.exec(readFileSync(`migrations/${f}`, 'utf8').replace(/--.*$/gm, '').replace(/\s*\n\s*/g, ' '));
});
afterAll(() => mf.dispose());
beforeEach(async () => {
  await db.batch([db.prepare('DELETE FROM sentences'), db.prepare('DELETE FROM reviews'), db.prepare('DELETE FROM meta'), db.prepare('DELETE FROM sentence_tags'), db.prepare('DELETE FROM sentence_vocab'), db.prepare('DELETE FROM lemma_freq'), db.prepare('DELETE FROM known_lemmas'), db.prepare('DELETE FROM episode_lines')]);
  await db.batch(rows.map(([id, tr, lit, col, level, type, words, eps]) =>
    db.prepare('INSERT INTO sentences (id, tr, literal, colloquial, level, type, words, n_occ, eps, occ) VALUES (?,?,?,?,?,?,?,?,?,?)').bind(id, tr, lit, col, level, type, words, eps.length, JSON.stringify(eps), JSON.stringify(eps.map(e => [e, 1000, 2000])))));
  await db.prepare("INSERT INTO meta VALUES ('levels', ?), ('total', '5'), ('episodes', '[[3,3],[70,3]]')").bind(JSON.stringify({ A1: 3, A2: 1, B1: 1 })).run();
});

describe('auth fails closed', () => {
  const ui = 'https://cumle.hanifcarroll.com';
  it('rejects unknown hosts', async () => expect((await call('/', {}, local(), 'https://evil.example')).status).toBe(404));
  it('accepts a configured APP_HOST and rejects other hosts', async () => {
    const env = { ...local(), APP_HOST: 'flashcards.example.org' };
    expect((await call('/', {}, env, 'https://flashcards.example.org')).status).toBe(403);
    expect((await call('/', {}, env, 'https://cumle.hanifcarroll.com')).status).toBe(404);
  });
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

const cards = async (q: string) => (await (await call('/api/cards?' + q)).json() as any).cards.map((c: any) => c.id);

describe('cards', () => {
  it('filters by level, type, episode, and length', async () => {
    expect(await cards('levels=A1')).toEqual([1, 2, 4]);
    expect(await cards('levels=A1&types=question')).toEqual([2]);
    expect(await cards('ep=70')).toEqual([2, 3, 4]);
    expect(await cards('len=long')).toEqual([5]);
    expect(await cards('levels=A1,B1&len=short&ep=70')).toEqual([2, 3, 4]);
  });
  it('returns full card fields', async () => {
    const r = await (await call('/api/cards?levels=B1')).json() as any;
    expect(r.cards[0]).toEqual({ id: 3, tr: 'Gelince haber ver.', literal: 'come-when news give.', colloquial: 'Let me know when you get here.', level: 'B1', type: 'imperative', words: 3, n_occ: 1, eps: [70], occ: [[70, 1000, 2000]], breakdown: null, tags: [], review: null });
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

describe('breakdown', () => {
  const entry = [{ w: 'Su', base: 'su', meaning: 'water', parts: '' }, { w: 'istiyorum', base: 'istemek', meaning: 'I want', parts: 'iste- want + -yor now + -um I' }];
  const first = async () => (await (await call('/api/cards?levels=A1&limit=1')).json() as any).cards[0];
  it('is null until generated and comes back parsed', async () => {
    expect((await first()).breakdown).toBeNull();
    await db.prepare('UPDATE sentences SET breakdown = ? WHERE id = 1').bind(JSON.stringify(entry)).run();
    expect((await first()).breakdown).toEqual(entry);
  });
  it('is null when the stored value is not a JSON array of word entries', async () => {
    for (const bad of ['{not json', '{"w":"Su"}', '["Su"]', '[null]', '']) {
      await db.prepare('UPDATE sentences SET breakdown = ? WHERE id = 1').bind(bad).run();
      const r = await call('/api/cards?levels=A1&limit=1');
      expect(r.status).toBe(200);
      expect((await r.json() as any).cards[0].breakdown).toBeNull();
    }
  });
});

describe('card lookup tables', () => {
  // What the tables must hold, worked out from sentences and reviews directly.
  const expected = async () => ({
    index: (await db.prepare(`SELECT 0 AS ep, id, level, type, (words > 4) + (words > 9) AS len FROM sentences WHERE id NOT IN (SELECT id FROM reviews)
      UNION SELECT e.value, s.id, s.level, s.type, (s.words > 4) + (s.words > 9) FROM sentences s, json_each(s.eps) e WHERE s.id NOT IN (SELECT id FROM reviews) ORDER BY 1, 2`).all()).results,
    counts: (await db.prepare(`SELECT ep, level, type, len, COUNT(*) AS n FROM (SELECT 0 AS ep, id, level, type, (words > 4) + (words > 9) AS len FROM sentences
      UNION SELECT e.value, s.id, s.level, s.type, (s.words > 4) + (s.words > 9) FROM sentences s, json_each(s.eps) e) GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`).all()).results,
  });
  const actual = async () => ({
    index: (await db.prepare('SELECT ep, id, level, type, len FROM card_index ORDER BY ep, id').all()).results,
    counts: (await db.prepare('SELECT ep, level, type, len, n FROM card_counts WHERE n <> 0 ORDER BY ep, level, type, len').all()).results,
  });
  const inStep = async () => expect(await actual()).toEqual(await expected());
  // The importer's own statement, so the triggers are tested against the SQL that really runs on D1.
  const upsert = (id: number, level: string, type: string, words: number, eps: number[]) =>
    db.prepare(upsertSentences([[id, `cümle ${id}`, `sentence ${id}`, `Sentence ${id}.`, level, type, words, eps.length, JSON.stringify(eps), JSON.stringify(eps.map(e => [e, 1000, 2000]))]])).run();

  it('match the seeded sentences', async () => {
    await inStep();
    expect((await actual()).index).toHaveLength(11);
  });
  it('follow the importer upsert on an existing row and a new row, and keep the breakdown', async () => {
    const breakdown = JSON.stringify([{ w: 'Su', base: 'su', meaning: 'water', parts: '' }]);
    const before = await actual();
    const set = await db.prepare(updateBreakdown({ id: 1, words: breakdown })).run(); // the breakdown uploader's statement
    expect(set.meta.rows_written).toBe(1);
    expect(await actual()).toEqual(before);

    await upsert(1, 'B2', 'statement', 6, [3, 9]);
    await upsert(6, 'C2', 'question', 2, [9, 9]);
    await inStep();
    expect(await db.prepare('SELECT level, breakdown FROM sentences WHERE id = 1').first()).toEqual({ level: 'B2', breakdown });
    expect((await db.prepare('SELECT ep, level, len FROM card_index WHERE id = 1 ORDER BY ep').all()).results).toEqual([{ ep: 0, level: 'B2', len: 1 }, { ep: 3, level: 'B2', len: 1 }, { ep: 9, level: 'B2', len: 1 }]);
    expect((await db.prepare('SELECT ep, n FROM card_counts WHERE level = ? AND n > 0 ORDER BY ep').bind('C2').all()).results).toEqual([{ ep: 0, n: 1 }, { ep: 9, n: 1 }]);
    expect(await cards('levels=B2,C2')).toEqual([1, 6]);
    expect(await cards('levels=A1')).toEqual([2, 4]);
    expect(await cards('ep=9')).toEqual([1, 6]);

    // Re-uploading the same translation changes no filter field, so it writes only the sentence row.
    expect((await upsert(1, 'B2', 'statement', 6, [3, 9])).meta.rows_written).toBe(1);
    await inStep();
  });
  it('follow reviews and deletes: a reviewed sentence is never offered as new, but still counts as matching', async () => {
    await post({ id: 2, result: 'known' });
    await inStep();
    const r = await (await call('/api/cards?levels=A1')).json() as any;
    expect(r.cards.map((c: any) => c.id)).toEqual([1, 4]);
    expect(r.total).toBe(3);
    // A sentence updated while it has a review stays out of the index, and returns when the review is deleted.
    await upsert(2, 'A2', 'question', 2, [70]);
    await inStep();
    await db.prepare('DELETE FROM reviews WHERE id = 2').run();
    await inStep();
    await db.prepare('DELETE FROM sentences WHERE id IN (2, 5)').run();
    await inStep();
  });
});

describe('cards read few rows', () => {
  // 600 synthetic sentences: 3 are C2, and 6 are in episode 9. Before the lookup tables a rare filter read every sentence.
  const fill = async () => {
    const insert = db.prepare('INSERT INTO sentences (id, tr, literal, colloquial, level, type, words, n_occ, eps, occ) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const many = Array.from({ length: 600 }, (_, i) => {
      const id = 1000 + i, eps = i % 100 === 7 ? [9] : [1 + (i % 4)];
      return insert.bind(id, `cümle ${id}`, `sentence ${id}`, `Sentence ${id}.`, i % 200 === 5 ? 'C2' : i % 2 ? 'A1' : 'B1', i % 3 ? 'statement' : 'question', 1 + (i % 12), 1, JSON.stringify(eps), JSON.stringify([[eps[0], 0, 1]]));
    });
    for (let i = 0; i < many.length; i += 50) await db.batch(many.slice(i, i + 50));
  };
  const measured = async (q: string) => {
    let read = 0;
    const wrap = (s: D1PreparedStatement): any => ({ raw: s, bind: (...a: unknown[]) => wrap(s.bind(...a)), all: async () => { const r = await s.all(); read += r.meta.rows_read; return r; } });
    const counting = { prepare: (sql: string) => wrap(db.prepare(sql)), batch: async (list: { raw: D1PreparedStatement }[]) => { const r = await db.batch(list.map(x => x.raw)); for (const x of r) read += x.meta.rows_read; return r; } };
    const body = await (await call('/api/cards?' + q, {}, { ...local(), DB: counting })).json() as any;
    return { ids: body.cards.map((c: any) => c.id) as number[], total: body.total as number, read };
  };
  const bruteForce = async (where: string) => ((await db.prepare(`SELECT id FROM sentences s WHERE ${where} ORDER BY id`).all()).results as { id: number }[]).map(r => r.id);

  it('for rare and broad filters alike, and returns the same cards as a full scan', async () => {
    await fill();
    const c2 = await measured('levels=C2');
    expect(c2.ids).toEqual(await bruteForce("level = 'C2'"));
    expect(c2).toMatchObject({ total: 3 });
    expect(c2.read).toBeLessThan(120);

    const ep9 = await measured('ep=9');
    expect(ep9.ids).toEqual(await bruteForce('EXISTS (SELECT 1 FROM json_each(s.eps) WHERE value = 9)'));
    expect(ep9.total).toBe(6);
    expect(ep9.read).toBeLessThan(120);

    const broad = await measured('levels=A1&types=statement&len=short');
    expect(broad.ids).toEqual((await bruteForce("level = 'A1' AND type = 'statement' AND words <= 4")).slice(0, 20));
    expect(broad.read).toBeLessThan(400);

    const none = await measured('levels=C2&types=question&len=long&ep=9');
    expect(none).toMatchObject({ ids: [], total: 0 });
    expect(none.read).toBeLessThan(120);
  });
  it('pages new cards with after, and still finds the last few once most of a filter is reviewed', async () => {
    await fill();
    const all = await bruteForce("level = 'A1' AND type = 'question'");
    const page1 = await measured('levels=A1&types=question');
    const page2 = await measured(`levels=A1&types=question&after=${page1.ids[19]}`);
    expect([...page1.ids, ...page2.ids]).toEqual(all.slice(0, 40));
    // Review all but the last two: the capped walk comes up short and the index seek finds them.
    const left = all.slice(-2);
    await db.batch(all.slice(0, -2).map(id => db.prepare('INSERT INTO reviews VALUES (?, ?, 1, 1, 0, 1)').bind(id, Date.now() + 86_400_000)));
    const rest = await measured('levels=A1&types=question');
    expect(rest.ids).toEqual(left);
    expect(rest.total).toBe(all.length);
    expect((await call('/api/cards?after=-1')).status).toBe(400);
  });
  it('reads only due reviews for the due list', async () => {
    await fill();
    const ids = await bruteForce("level = 'B1'");
    await db.batch(ids.slice(0, 80).map((id, i) => db.prepare('INSERT INTO reviews VALUES (?, ?, 1, 1, 0, 1)').bind(id, i < 3 ? i + 1 : Date.now() + 86_400_000)));
    const r = await measured('levels=B1&limit=3');
    expect(r.ids).toEqual(ids.slice(0, 3));
    expect(r.read).toBeLessThan(60);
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
  it('applies a retried answer once when it carries the review version it was made against', async () => {
    const send = async (seen: number, result = 'known') => (await post({ id: 2, result, seen })).json() as any;
    const first = await send(0);
    expect(first).toMatchObject({ interval: 1, applied: true });
    // The response was lost and the client sends the same answer again: nothing changes.
    const again = await send(0);
    expect(again).toEqual({ ...first, applied: false });
    expect(await db.prepare('SELECT interval, reps FROM reviews WHERE id = 2').first()).toEqual({ interval: 1, reps: 1 });
    // The next answer is made against the new version and applies.
    const second = await send(first.last);
    expect(second).toMatchObject({ interval: 2.5, applied: true });
    expect(second.last).toBeGreaterThan(first.last);
    expect(await send(first.last, 'again')).toMatchObject({ interval: 2.5, applied: false });
    expect((await post({ id: 2, result: 'known', seen: -1 })).status).toBe(400);
    expect((await post({ id: 999, result: 'known', seen: 0 })).status).toBe(404);
  });
  it('gives two answers in the same millisecond different versions', async () => {
    const spy = spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const a = await (await post({ id: 1, result: 'again', seen: 0 })).json() as any;
      const b = await (await post({ id: 1, result: 'known', seen: a.last })).json() as any;
      expect(b).toMatchObject({ applied: true, interval: 1, last: a.last + 1 });
    } finally { spy.mockRestore(); }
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

describe('grammar tags and watched-episode filters', () => {
  it('filters cards by grammar tag, length, and maxEp, and includes due reviews first', async () => {
    await db.batch([
      db.prepare("INSERT INTO sentence_tags VALUES ('to-e', 2, 'A1', 'question', 0, 3)"),
      db.prepare("INSERT INTO sentence_tags VALUES ('to-e', 5, 'A2', 'statement', 2, 3)"),
      db.prepare("INSERT INTO sentence_tags VALUES ('when-ince', 3, 'B1', 'imperative', 0, 70)"),
      db.prepare("INSERT OR REPLACE INTO meta VALUES ('tags', ?)").bind(JSON.stringify({ 'to-e': 2, 'when-ince': 1 })),
    ]);

    const m = await (await call('/api/meta')).json() as any;
    expect(m.tags).toEqual({ 'to-e': 2, 'when-ince': 1 });

    expect(await cards('tag=to-e')).toEqual([2, 5]);
    expect(await cards('tag=to-e&len=short')).toEqual([2]);
    expect(await cards('tag=when-ince&maxEp=63')).toEqual([]);
    expect(await cards('tag=when-ince&maxEp=70')).toEqual([3]);

    // Due reviews come first inside a tag filter
    await post({ id: 5, result: 'again' });
    await db.prepare('UPDATE reviews SET due = 0 WHERE id = 5').run();
    const r = await (await call('/api/cards?tag=to-e')).json() as any;
    expect(r.cards.map((c: any) => c.id)).toEqual([5, 2]);
    expect(r.due).toBe(1);
    expect(r.total).toBe(2);
  });

  it('filters by maxEp without a tag and rejects invalid tag/maxEp values', async () => {
    const r = await (await call('/api/cards?maxEp=10')).json() as any;
    expect(r.cards.map((c: any) => c.id)).toEqual([1, 2, 5]);
    expect(r.total).toBeNull();

    for (const q of ['tag=not-a-tag', 'maxEp=0', 'maxEp=abc']) {
      expect((await call('/api/cards?' + q)).status).toBe(400);
    }
  });
});

describe('media R2 range streaming and Access enforcement', () => {
  it('streams full and byte-range audio clips and WebP sprite sheets, failing closed behind Access', async () => {
    const audioBytes = new Uint8Array(2048);
    for (let i = 0; i < audioBytes.length; i++) audioBytes[i] = i % 251;
    await media.put('audio/ep003.m4a', audioBytes, { httpMetadata: { contentType: 'audio/mp4' } });
    await media.put('sheets/ep003/sheet-01.webp', new Uint8Array([82, 73, 70, 70]), { httpMetadata: { contentType: 'image/webp' } });

    const unauth = await call('/media/audio/3', {}, { DB: db, ASSETS: assets, MEDIA: media }, 'https://cumle.hanifcarroll.com');
    expect(unauth.status).toBe(403);

    const full = await call('/media/audio/3');
    expect(full.status).toBe(200);
    expect(full.headers.get('Content-Type')).toBe('audio/mp4');
    expect(full.headers.get('Accept-Ranges')).toBe('bytes');
    expect(full.headers.get('Cache-Control')).toContain('immutable');
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(audioBytes);

    const partial = await call('/media/audio/3', { headers: { Range: 'bytes=100-199' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('Content-Range')).toBe('bytes 100-199/2048');
    expect(partial.headers.get('Content-Length')).toBe('100');
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(audioBytes.slice(100, 200));

    // iOS AVPlayer sends Range: bytes=0-1 first to probe range support.
    const probe = await call('/media/audio/3', { headers: { Range: 'bytes=0-1' } });
    expect(probe.status).toBe(206);
    expect(probe.headers.get('Content-Range')).toBe('bytes 0-1/2048');
    expect(probe.headers.get('Content-Length')).toBe('2');
    expect(probe.headers.get('Accept-Ranges')).toBe('bytes');
    expect(new Uint8Array(await probe.arrayBuffer())).toEqual(audioBytes.slice(0, 2));

        const open = await call('/media/audio/3', { headers: { Range: 'bytes=0-' } });
    expect(open.status).toBe(206);
    expect(open.headers.get('Content-Range')).toBe('bytes 0-2047/2048');
    expect(new Uint8Array(await open.arrayBuffer())).toEqual(audioBytes);

    const openTail = await call('/media/audio/3', { headers: { Range: 'bytes=1500-' } });
    expect(openTail.status).toBe(206);
    expect(openTail.headers.get('Content-Range')).toBe('bytes 1500-2047/2048');
    expect(new Uint8Array(await openTail.arrayBuffer())).toEqual(audioBytes.slice(1500));

    expect((await call('/media/audio/3', { headers: { Range: 'bytes=5000-6000' } })).status).toBe(416);
    expect((await call('/media/audio/99')).status).toBe(404);
    expect((await call('/media/audio/999')).status).toBe(400);

    const sheet = await call('/media/sheet/3/1');
    expect(sheet.status).toBe(200);
    expect(sheet.headers.get('Content-Type')).toBe('image/webp');
    expect(sheet.headers.get('Cache-Control')).toContain('immutable');
    expect((await call('/media/sheet/3/0')).status).toBe(400);
    expect((await call('/media/sheet/3/2')).status).toBe(404);
  });

  it('slices standalone faststart .m4a clips from R2 via /media/clip/:ep', async () => {
    const { full } = buildSyntheticM4a(180);
    await media.put('audio/ep003.m4a', full, { httpMetadata: { contentType: 'audio/mp4' } });

    const unauth = await call('/media/clip/3?s=1000&e=3000', {}, { DB: db, ASSETS: assets, MEDIA: media }, 'https://cumle.hanifcarroll.com');
    expect(unauth.status).toBe(403);

    const clipRes = await call('/media/clip/3?s=1000&e=3000');
    expect(clipRes.status).toBe(200);
    expect(clipRes.headers.get('Content-Type')).toBe('audio/mp4');
    expect(clipRes.headers.get('Accept-Ranges')).toBe('bytes');
    expect(clipRes.headers.get('Cache-Control')).toContain('immutable');
    const clipBytes = new Uint8Array(await clipRes.arrayBuffer());
    expect(clipBytes.byteLength).toBeLessThan(full.byteLength);
    expect(parseMp4AudioIndex(clipBytes).frameSizes.length).toBeGreaterThan(20);

    const probe = await call('/media/clip/3?s=1000&e=3000', { headers: { Range: 'bytes=0-1' } });
    expect(probe.status).toBe(206);
    expect(probe.headers.get('Content-Range')).toBe(`bytes 0-1/${clipBytes.byteLength}`);
    expect(new Uint8Array(await probe.arrayBuffer())).toEqual(clipBytes.slice(0, 2));

    expect((await call('/media/clip/3?s=1000&e=3000', { method: 'HEAD' })).status).toBe(200);
    expect((await call('/media/clip/3?s=5000&e=1000')).status).toBe(400);
    expect((await call('/media/clip/99?s=1000&e=3000')).status).toBe(404);
  });
});

describe('smart i+1 ordering, known lemmas, episode reader, and sprint', () => {
  it('orders cards i+1 first via known_lemmas and supports /api/lemma toggles', async () => {
    await db.batch([
      db.prepare('UPDATE sentences SET breakdown = ? WHERE id = 1').bind(JSON.stringify([{ w: 'Su', base: 'su', meaning: 'water' }, { w: 'istiyorum', base: 'istemek', meaning: 'I want' }])),
      db.prepare('UPDATE sentences SET breakdown = ? WHERE id = 2').bind(JSON.stringify([{ w: 'Nereye', base: 'nere', meaning: 'where to' }, { w: 'gidiyorsun', base: 'gitmek', meaning: 'you are going' }])),
      db.prepare("INSERT INTO lemma_freq VALUES ('gitmek', 1, 500), ('istemek', 2, 400), ('su', 5, 200), ('nere', 120, 20)"),
      db.prepare("INSERT INTO sentence_vocab VALUES (1, ?, 2, 5, 10)").bind(JSON.stringify(['su', 'istemek'])),
      db.prepare("INSERT INTO sentence_vocab VALUES (2, ?, 2, 120, 100)").bind(JSON.stringify(['nere', 'gitmek'])),
    ]);

    // Know "istemek": sentence 1 becomes i+1 (only "su" unknown), sentence 2 has 2 unknowns -> sentence 1 wins even with exclude test.
    const tog = await call('/api/lemma', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lemma: 'İstemek', known: true }),
    });
    expect(tog.status).toBe(200);
    expect(await tog.json()).toMatchObject({ lemma: 'istemek', known: true, knownWords: 1 });

    const r = await (await call('/api/cards?levels=A1&types=statement,question&sort=smart')).json() as any;
    expect(r.cards[0].id).toBe(1);
    expect(r.cards[0].unknownLemmas).toEqual(['su']);
    expect(r.cards[0].knownCount).toBe(1);

    const ex = await (await call('/api/cards?levels=A1&types=statement,question&sort=smart&exclude=1')).json() as any;
    expect(ex.cards.map((c: any) => c.id)).not.toContain(1);

    // Reviewing known learns remaining words automatically
    const rev = await (await post({ id: 1, result: 'known' })).json() as any;
    expect(rev.knownWords).toBeGreaterThanOrEqual(2);
    expect(await db.prepare("SELECT strength FROM known_lemmas WHERE lemma = 'su'").first()).toEqual({ strength: 1 });

    const untog = await call('/api/lemma', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lemma: 'su', known: false }),
    });
    expect((await untog.json()) as any).toMatchObject({ lemma: 'su', known: false });
  });

  it('returns chronological episode lines, pre-watch prep cards, and unambiguous sprint questions', async () => {
    await db.batch([
      db.prepare('UPDATE sentences SET breakdown = ? WHERE id = 1').bind(JSON.stringify([{ w: 'Su', base: 'su', meaning: 'water' }, { w: 'istiyorum', base: 'istemek', meaning: 'I want', parts: 'iste- want + -iyor (now) + -um (I)' }])),
      db.prepare('UPDATE sentences SET breakdown = ? WHERE id = 2').bind(JSON.stringify([{ w: 'Nereye', base: 'nere', meaning: 'to where', parts: 'nere + -ye (to)' }, { w: 'gidiyorsun', base: 'gitmek', meaning: 'you go', parts: 'git- go + -iyor (now) + -sun (you)' }])),
      db.prepare("INSERT INTO episode_lines VALUES (3, 5000, 7000, 2), (3, 1000, 2500, 1)"),
      db.prepare("INSERT INTO sentence_tags VALUES ('to-e', 2, 'A1', 'question', 0, 3)"),
      db.prepare("INSERT INTO known_lemmas VALUES ('istemek', 1, 1000)"),
    ]);

    const ep = await (await call('/api/episode/3')).json() as any;
    expect(ep.total).toBe(2);
    expect(ep.lines.map((l: any) => l.id)).toEqual([1, 2]);
    expect(ep.lines[0].startMs).toBe(1000);
    expect(ep.knownLemmas).toEqual(['istemek']);

    const prep = await (await call('/api/episode/3/prep')).json() as any;
    expect(prep.ep).toBe(3);
    expect(prep.totalLines).toBe(2);
    expect(prep.knownWordShare).toBeGreaterThan(0);
    expect(prep.cards[0].id).toBe(1); // i+1 card prioritized

    const sprint = await (await call('/api/sprint?mode=cases&count=5')).json() as any;
    expect(sprint.questions.length).toBeGreaterThanOrEqual(1);
    expect(sprint.questions[0].tag).toBe('to-e');
    expect(sprint.questions[0].choices).toHaveLength(2);
  });
});


describe('card edit and delete endpoints', () => {
  it('PATCH /api/cards/:id updates card fields, words, breakdown, indexes, tags, vocab, and meta', async () => {
    await db.batch([
      db.prepare("INSERT INTO meta (key, value) VALUES ('types', ?)").bind(JSON.stringify({ statement: 3, question: 1, imperative: 1, interjection: 1 })),
      db.prepare("INSERT INTO lemma_freq VALUES ('gelmek', 3, 250)"),
      db.prepare("INSERT INTO sentence_tags VALUES ('present-iyor', 1, 'A1', 'statement', 0, 3)"),
      db.prepare("INSERT INTO sentence_vocab VALUES (1, ?, 2, 5, 10)").bind(JSON.stringify(['su', 'istemek'])),
    ]);

    const res = await call('/api/cards/1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tr: 'Ben şimdi eve geliyorum.',
        colloquial: 'I am coming home now.',
        literal: 'I now home-to come-am.',
        level: 'A2',
        type: 'question',
        breakdown: [
          { w: 'Ben', base: 'ben', meaning: 'I' },
          { w: 'şimdi', base: 'şimdi', meaning: 'now' },
          { w: 'eve', base: 'ev', meaning: 'to home', parts: 'ev + -e (to)' },
          { w: 'geliyorum', base: 'gelmek', meaning: 'I am coming', parts: 'gel- + -iyor + -um' },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.card.tr).toBe('Ben şimdi eve geliyorum.');
    expect(body.card.words).toBe(4);
    expect(body.card.level).toBe('A2');
    expect(body.card.type).toBe('question');
    expect(body.card.breakdown).toHaveLength(4);
    expect(body.card.tags).toContain('present-iyor');
    expect(body.card.tags).toContain('to-e');

    const row = await db.prepare('SELECT tr, level, type, words FROM sentences WHERE id = 1').first<any>();
    expect(row).toEqual({ tr: 'Ben şimdi eve geliyorum.', level: 'A2', type: 'question', words: 4 });

    const idxRows = await db.prepare('SELECT ep, level, type FROM card_index WHERE id = 1').all<any>();
    expect(idxRows.results).toEqual([
      { ep: 0, level: 'A2', type: 'question' },
      { ep: 3, level: 'A2', type: 'question' },
    ]);

    const tagRows = await db.prepare('SELECT tag, level, type FROM sentence_tags WHERE id = 1').all<any>();
    expect(tagRows.results.map((r: any) => r.tag).sort()).toEqual(['present-iyor', 'to-e']);
    expect(tagRows.results.every((r: any) => r.level === 'A2' && r.type === 'question')).toBe(true);

    const vocab = await db.prepare('SELECT lemmas, lemma_count FROM sentence_vocab WHERE id = 1').first<any>();
    expect(JSON.parse(vocab.lemmas)).toEqual(['ben', 'şimdi', 'ev', 'gelmek']);
    expect(vocab.lemma_count).toBe(4);

    const metaRows = await db.prepare("SELECT key, value FROM meta WHERE key IN ('levels', 'types')").all<{ key: string; value: string }>();
    const metaMap = Object.fromEntries(metaRows.results.map(r => [r.key, JSON.parse(r.value)]));
    expect(metaMap.levels).toEqual({ A1: 2, A2: 2, B1: 1 });
    expect(metaMap.types.statement).toBe(2);
    expect(metaMap.types.question).toBe(2);

    expect((await call('/api/cards/1', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ level: 'Z9' }) })).status).toBe(400);
    expect((await call('/api/cards/1', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tr: '   ' }) })).status).toBe(400);
    expect((await call('/api/cards/999999', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tr: 'Test.' }) })).status).toBe(404);
  });

  it('DELETE /api/cards/:id removes reviewed and unreviewed cards cleanly across all tables and meta', async () => {
    await db.batch([
      db.prepare("INSERT INTO meta (key, value) VALUES ('types', ?)").bind(JSON.stringify({ statement: 2, question: 1, imperative: 1, interjection: 1 })),
      db.prepare("INSERT INTO sentence_tags VALUES ('to-e', 2, 'A1', 'question', 0, 3)"),
      db.prepare("INSERT INTO sentence_vocab VALUES (2, ?, 2, 5, 10)").bind(JSON.stringify(['nere', 'gitmek'])),
      db.prepare('INSERT INTO episode_lines VALUES (3, 1000, 2000, 2), (70, 3000, 4000, 2)'),
    ]);
    await post({ id: 2, result: 'known' });

    const delReviewed = await call('/api/cards/2', { method: 'DELETE' });
    expect(delReviewed.status).toBe(200);
    expect(await delReviewed.json()).toEqual({ ok: true, id: 2 });

    expect(await db.prepare('SELECT COUNT(*) AS n FROM sentences WHERE id = 2').first()).toEqual({ n: 0 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE id = 2').first()).toEqual({ n: 0 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM card_index WHERE id = 2').first()).toEqual({ n: 0 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM sentence_tags WHERE id = 2').first()).toEqual({ n: 0 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM sentence_vocab WHERE id = 2').first()).toEqual({ n: 0 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM episode_lines WHERE id = 2').first()).toEqual({ n: 0 });

    const delUnreviewed = await call('/api/cards/1', { method: 'DELETE' });
    expect(delUnreviewed.status).toBe(200);

    const counts = await db.prepare('SELECT COALESCE(SUM(n), 0) AS n FROM card_counts WHERE ep = 0').first();
    const sents = await db.prepare('SELECT COUNT(*) AS n FROM sentences').first();
    expect(counts).toEqual(sents);

    const metaRows = await db.prepare("SELECT key, value FROM meta WHERE key IN ('total', 'levels', 'types')").all<{ key: string; value: string }>();
    const metaMap = Object.fromEntries(metaRows.results.map(r => [r.key, JSON.parse(r.value)]));
    expect(metaMap.total).toBe(3);
    expect(metaMap.levels).toEqual({ A1: 1, A2: 1, B1: 1 });
    expect(metaMap.types).toEqual({ statement: 1, question: 0, imperative: 1, interjection: 1 });

    expect((await call('/api/cards/2', { method: 'DELETE' })).status).toBe(404);
  });
});
