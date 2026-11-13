import { Hono } from 'hono';
import type { AppEnv } from './env';

export const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
export const TYPES = ['statement', 'question', 'imperative', 'exclamation', 'interjection', 'fragment'];
const LENGTHS: Record<string, [number, number]> = { short: [1, 4], medium: [5, 9], long: [10, 10000] };
const DAY = 86_400_000;

type Row = { id: number; tr: string; literal: string; colloquial: string; level: string; type: string; words: number; n_occ: number; eps: string; occ: string; due: number | null; interval: number | null; reps: number | null };
const card = (r: Row) => ({
  id: r.id, tr: r.tr, literal: r.literal, colloquial: r.colloquial, level: r.level, type: r.type, words: r.words, n_occ: r.n_occ,
  eps: JSON.parse(r.eps), occ: JSON.parse(r.occ), review: r.due == null ? null : { due: r.due, interval: r.interval, reps: r.reps },
});

const list = (v: string | undefined, allowed: string[]) => {
  const items = (v ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (items.some(i => !allowed.includes(i))) throw new BadRequest();
  return items.length ? items : allowed;
};
class BadRequest extends Error {}

export const api = new Hono<AppEnv>();
api.onError((err, c) => (err instanceof BadRequest || err instanceof SyntaxError ? c.json({ error: 'invalid_request' }, 400) : c.json({ error: 'internal_error' }, 500)));

api.get('/meta', async c => {
  const now = Date.now();
  const [meta, counts] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT key, value FROM meta'),
    c.env.DB.prepare('SELECT COUNT(*) AS reviewed, SUM(due <= ?) AS due FROM reviews').bind(now),
  ]);
  const m = Object.fromEntries((meta.results as { key: string; value: string }[]).map(r => [r.key, JSON.parse(r.value)]));
  const n = counts.results[0] as { reviewed: number; due: number | null };
  return c.json({ episodes: m.episodes ?? [], levels: m.levels ?? {}, types: m.types ?? {}, total: m.total ?? 0, updated: m.updated ?? null, reviewed: n.reviewed, due: n.due ?? 0 });
});

api.get('/cards', async c => {
  const levels = list(c.req.query('levels'), LEVELS), types = list(c.req.query('types'), TYPES);
  const ep = c.req.query('ep'), len = c.req.query('len');
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 20) || 20, 1), 50);
  if (ep !== undefined && !/^\d{1,3}$/.test(ep)) throw new BadRequest();
  if (len !== undefined && !LENGTHS[len]) throw new BadRequest();
  const where = [`s.level IN (${levels.map(() => '?').join(',')})`, `s.type IN (${types.map(() => '?').join(',')})`];
  const binds: (string | number)[] = [...levels, ...types];
  if (ep !== undefined) { where.push('EXISTS (SELECT 1 FROM json_each(s.eps) WHERE value = ?)'); binds.push(Number(ep)); }
  if (len) { where.push('s.words BETWEEN ? AND ?'); binds.push(...LENGTHS[len]); }
  const filter = where.join(' AND '), now = Date.now();
  const cols = 's.*, r.due, r.interval, r.reps';
  const [due, dueCount] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT ${cols} FROM reviews r JOIN sentences s ON s.id = r.id WHERE r.due <= ? AND ${filter} ORDER BY r.due LIMIT ?`).bind(now, ...binds, limit),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM reviews r JOIN sentences s ON s.id = r.id WHERE r.due <= ? AND ${filter}`).bind(now, ...binds),
  ]);
  const cards = (due.results as Row[]).map(card);
  if (cards.length < limit) {
    // New cards in id order, which is a stable shuffle (ids are hashes); the scan stops at the limit.
    const fresh = await c.env.DB.prepare(`SELECT ${cols} FROM sentences s LEFT JOIN reviews r ON r.id = s.id WHERE r.id IS NULL AND ${filter} ORDER BY s.id LIMIT ?`).bind(...binds, limit - cards.length).all<Row>();
    cards.push(...fresh.results.map(card));
  }
  return c.json({ cards, due: (dueCount.results[0] as { n: number }).n });
});

api.post('/review', async c => {
  const body = await c.req.json<{ id?: unknown; result?: unknown }>();
  if (!Number.isSafeInteger(body.id) || (body.result !== 'again' && body.result !== 'known')) throw new BadRequest();
  const id = body.id as number, now = Date.now();
  const exists = await c.env.DB.prepare('SELECT s.id, r.interval, r.reps, r.lapses FROM sentences s LEFT JOIN reviews r ON r.id = s.id WHERE s.id = ?').bind(id).first<{ interval: number | null; reps: number | null; lapses: number | null }>();
  if (!exists) return c.json({ error: 'not_found' }, 404);
  const prev = exists.interval ?? 0;
  const interval = body.result === 'known' ? (prev > 0 ? prev * 2.5 : 1) : 0;
  const due = body.result === 'known' ? now + interval * DAY : now + 60_000;
  const reps = (exists.reps ?? 0) + (body.result === 'known' ? 1 : 0);
  const lapses = (exists.lapses ?? 0) + (body.result === 'again' && prev > 0 ? 1 : 0);
  await c.env.DB.prepare('INSERT INTO reviews (id, due, interval, reps, lapses, last) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET due=excluded.due, interval=excluded.interval, reps=excluded.reps, lapses=excluded.lapses, last=excluded.last')
    .bind(id, due, interval, reps, lapses, now).run();
  return c.json({ id, due, interval });
});
