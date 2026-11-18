// Prints D1 rows read and written per API request against the local seeded D1 (.wrangler/state). Usage: bun scripts/measure.ts
// Stop `bun run dev` first: both open the same SQLite file. It answers one never-reviewed sentence and deletes only that review at the end.
import { Miniflare } from 'miniflare';
import app from '../src/index';

const mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("")}}', compatibilityDate: '2026-07-30', d1Databases: { DB: '66ff6679-7ad3-4456-a6be-c6b9dcf40f48' }, d1Persist: '.wrangler/state/v3/d1' });
const real = (await mf.getD1Database('DB')) as unknown as D1Database;
let read = 0, written = 0, trips = 0;
const count = (m?: { rows_read?: number; rows_written?: number }) => { read += m?.rows_read ?? 0; written += m?.rows_written ?? 0; };
const wrap = (s: D1PreparedStatement): any => ({
  raw: s,
  bind: (...a: unknown[]) => wrap(s.bind(...a)),
  all: async () => { trips++; const r = await s.all(); count(r.meta); return r; },
  run: async () => { trips++; const r = await s.run(); count(r.meta); return r; },
  first: async () => { trips++; const r = await s.all(); count(r.meta); return r.results[0] ?? null; },
});
const db = {
  prepare: (q: string) => wrap(real.prepare(q)),
  batch: async (list: { raw: D1PreparedStatement }[]) => { trips++; const r = await real.batch(list.map(x => x.raw)); r.forEach(x => count(x.meta)); return r; },
} as unknown as D1Database;
const env = { DB: db, ASSETS: { fetch: async () => new Response('') }, DEV_ALLOW_INSECURE: 'true' };

// A sentence with no review (card_index holds only those), so the review this script writes is the only one it can remove.
const first = (await real.prepare("SELECT id FROM card_index WHERE ep = 0 AND level IN ('A1', 'A2') ORDER BY id LIMIT 1").first<{ id: number }>())!.id;
let created: number | null = null;
const cases: [string, string, RequestInit?][] = [
  ['meta', '/api/meta'],
  ['cards: defaults', '/api/cards?levels=A1,A2&types=statement,question,imperative,exclamation,interjection'],
  ['cards: A1 only', '/api/cards?levels=A1'],
  ['cards: C2 only', '/api/cards?levels=C2'],
  ['cards: episode 7', '/api/cards?ep=7'],
  ['cards: episode 104', '/api/cards?ep=104'],
  ['cards: defaults + episode 7', '/api/cards?levels=A1,A2&types=statement,question,imperative,exclamation,interjection&ep=7'],
  ['cards: short', '/api/cards?len=short'],
  ['cards: C1 interjection long (few or no matches)', '/api/cards?levels=C1&types=interjection&len=long'],
  ['cards: defaults, next page', `/api/cards?levels=A1,A2&types=statement,question,imperative,exclamation,interjection&after=${first}`],
  ['review', '/api/review', { method: 'POST', body: JSON.stringify({ id: first, result: 'known', seen: 0 }), headers: { 'Content-Type': 'application/json' } }],
];
console.log('| request | status | cards | rows read | rows written | D1 round trips | ms |\n|---|---|---|---|---|---|---|');
for (const [name, path, init] of cases) {
  read = written = trips = 0;
  const t = performance.now(), res = await app.request('http://localhost' + path, init, env), body = await res.json() as any;
  if (name === 'review' && body.applied) created = body.last;
  console.log(`| ${name} | ${res.status} | ${body.cards?.length ?? ''} | ${read} | ${written} | ${trips} | ${(performance.now() - t).toFixed(0)} |`);
}
// Only the review version this run created: if `seen: 0` was not applied, the row is someone else's and stays.
if (created !== null) await real.prepare('DELETE FROM reviews WHERE id = ? AND last = ?').bind(first, created).run();
await mf.dispose();
