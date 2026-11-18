import { Hono } from 'hono';
import type { AppEnv } from './env';

export const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
export const TYPES = ['statement', 'question', 'imperative', 'exclamation', 'interjection', 'fragment'];
// Length buckets as stored in card_index.len: short is 1 to 4 words, medium 5 to 9, long 10 or more.
const LENGTHS: Record<string, { bucket: number; words: [number, number] }> = { short: { bucket: 0, words: [1, 4] }, medium: { bucket: 1, words: [5, 9] }, long: { bucket: 2, words: [10, 1_000_000] } };
const DAY = 86_400_000;

type Row = { id: number; tr: string; literal: string; colloquial: string; level: string; type: string; words: number; n_occ: number; eps: string; occ: string; breakdown: string | null; due: number | null; interval: number | null; reps: number | null; last: number | null };
const COLS = 's.id, s.tr, s.literal, s.colloquial, s.level, s.type, s.words, s.n_occ, s.eps, s.occ, s.breakdown';

function breakdown(json: string | null) {
  if (!json) return null;
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) && v.every(e => e && typeof e.w === 'string') ? v : null;
  } catch { return null; }
}
const card = (r: Row) => ({
  id: r.id, tr: r.tr, literal: r.literal, colloquial: r.colloquial, level: r.level, type: r.type, words: r.words, n_occ: r.n_occ,
  eps: JSON.parse(r.eps), occ: JSON.parse(r.occ), breakdown: breakdown(r.breakdown),
  review: r.due == null ? null : { due: r.due, interval: r.interval, reps: r.reps, last: r.last },
});

const list = (v: string | undefined, allowed: string[]) => {
  const items = (v ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (items.some(i => !allowed.includes(i))) throw new BadRequest();
  return items.length ? items : allowed;
};
const marks = (n: number) => Array(n).fill('?').join(',');
class BadRequest extends Error {}

export const api = new Hono<AppEnv>();
api.onError((err, c) => (err instanceof BadRequest || err instanceof SyntaxError ? c.json({ error: 'invalid_request' }, 400) : c.json({ error: 'internal_error' }, 500)));

api.get('/meta', async c => {
  const [meta, counts] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT key, value FROM meta'),
    c.env.DB.prepare('SELECT (SELECT COUNT(*) FROM reviews) AS reviewed, (SELECT COUNT(*) FROM reviews WHERE due <= ?) AS due').bind(Date.now()),
  ]);
  const m = Object.fromEntries((meta.results as { key: string; value: string }[]).map(r => [r.key, JSON.parse(r.value)]));
  const n = counts.results[0] as { reviewed: number; due: number };
  return c.json({ episodes: m.episodes ?? [], levels: m.levels ?? {}, types: m.types ?? {}, total: m.total ?? 0, updated: m.updated ?? null, reviewed: n.reviewed, due: n.due });
});

api.get('/cards', async c => {
  const q = (k: string) => c.req.query(k);
  const levels = list(q('levels'), LEVELS), types = list(q('types'), TYPES);
  const ep = q('ep'), len = q('len'), after = q('after');
  const limit = Math.min(Math.max(Number(q('limit') ?? 20) || 20, 1), 50);
  if (ep !== undefined && !/^[1-9]\d{0,2}$/.test(ep)) throw new BadRequest();
  if (len !== undefined && !LENGTHS[len]) throw new BadRequest();
  if (after !== undefined && !(/^\d{1,16}$/.test(after) && Number.isSafeInteger(Number(after)))) throw new BadRequest();
  const db = c.env.DB, now = Date.now(), epKey = Number(ep ?? 0);

  // The same filter three ways: on card_index / card_counts columns (i), and on sentences (s) for cards that already have a review.
  const cell = `level IN (${marks(levels.length)}) AND type IN (${marks(types.length)})${len ? ' AND len = ?' : ''}`;
  const cellBinds: (string | number)[] = [...levels, ...types, ...(len ? [LENGTHS[len].bucket] : [])];
  const sent = `s.level IN (${marks(levels.length)}) AND s.type IN (${marks(types.length)})${len ? ' AND s.words BETWEEN ? AND ?' : ''}${ep ? ' AND EXISTS (SELECT 1 FROM json_each(s.eps) WHERE value = ?)' : ''}`;
  const sentBinds: (string | number)[] = [...levels, ...types, ...(len ? LENGTHS[len].words : []), ...(ep ? [epKey] : [])];
  // reviews_due gives the due cards oldest first, so the list stops at its limit; both read only due reviews.
  const dueFrom = `FROM reviews r INDEXED BY reviews_due CROSS JOIN sentences s ON s.id = r.id WHERE r.due <= ? AND ${sent}`;

  const [counts, due, dueCount] = await db.batch([
    db.prepare(`SELECT COALESCE(SUM(n), 0) AS inEpisode, COALESCE(SUM(CASE WHEN ${cell} THEN n END), 0) AS matching FROM card_counts WHERE ep = ?`).bind(...cellBinds, epKey),
    db.prepare(`SELECT ${COLS}, r.due, r.interval, r.reps, r.last ${dueFrom} ORDER BY r.due LIMIT ?`).bind(now, ...sentBinds, limit),
    db.prepare(`SELECT COUNT(*) AS n ${dueFrom}`).bind(now, ...sentBinds),
  ]);
  const { inEpisode, matching } = counts.results[0] as { inEpisode: number; matching: number };
  const cards = (due.results as Row[]).map(card);

  const want = limit - cards.length;
  if (want > 0 && matching > 0) {
    // New cards come in id order, which is a stable shuffle (ids are hashes). card_index holds only sentences without a review.
    // The inner query picks ids from card_index alone, so sentences rows are read only for the cards returned.
    const fresh = (ids: string, binds: (string | number)[]) =>
      db.prepare(`SELECT ${COLS}, NULL AS due, NULL AS interval, NULL AS reps, NULL AS last FROM (${ids}) i CROSS JOIN sentences s ON s.id = i.id ORDER BY i.id`).bind(...binds).all<Row>();
    const cursor = Number(after ?? 0);
    // A broad filter walks the episode in id order and stops at the limit, reading about want / (share that matches) rows.
    // A rare filter (C2, one type in one episode) seeks its cells instead, reading only matching rows. Pick the cheaper.
    const walkCost = Math.ceil((want * inEpisode) / matching);
    let rows: Row[] = [];
    if (walkCost < matching) {
      // The walk is capped: once most of a filter has been reviewed the estimate is too low, and the seek below takes over.
      rows = (await fresh(`SELECT id FROM (SELECT id, level, type, len FROM card_index NOT INDEXED WHERE ep = ? AND id > ? ORDER BY id LIMIT ?) WHERE ${cell} LIMIT ?`, [epKey, cursor, walkCost * 3 + 200, ...cellBinds, want])).results;
    }
    if (rows.length < want) rows = (await fresh(`SELECT id FROM card_index INDEXED BY card_index_cell WHERE ep = ? AND id > ? AND ${cell} ORDER BY id LIMIT ?`, [epKey, cursor, ...cellBinds, want])).results;
    cards.push(...rows.map(card));
  }
  return c.json({ cards, due: (dueCount.results[0] as { n: number }).n, total: matching });
});

api.post('/review', async c => {
  const body = await c.req.json<{ id?: unknown; result?: unknown; seen?: unknown }>();
  if (!Number.isSafeInteger(body.id) || (body.result !== 'again' && body.result !== 'known')) throw new BadRequest();
  if (body.seen !== undefined && !(Number.isSafeInteger(body.seen) && (body.seen as number) >= 0)) throw new BadRequest();
  const id = body.id as number, known = body.result === 'known', now = Date.now(), db = c.env.DB;
  // `seen` is the review's `last` the client answered against (0 for a new card). The write applies only if the review is
  // still in that state, so a retried or duplicated answer never multiplies the interval twice. Without `seen` it always applies.
  const seen = (body.seen as number | undefined) ?? null;
  const [write, read] = await db.batch([
    db.prepare(`INSERT INTO reviews (id, due, interval, reps, lapses, last)
      SELECT id, ?1, ?2, ?3, 0, ?4 FROM sentences WHERE id = ?5
      ON CONFLICT(id) DO UPDATE SET
        due = CASE WHEN ?3 = 1 THEN ?4 + (CASE WHEN reviews.interval > 0 THEN reviews.interval * 2.5 ELSE 1 END) * ${DAY} ELSE excluded.due END,
        interval = CASE WHEN ?3 = 1 THEN (CASE WHEN reviews.interval > 0 THEN reviews.interval * 2.5 ELSE 1 END) ELSE 0 END,
        reps = reviews.reps + ?3,
        lapses = reviews.lapses + (?3 = 0 AND reviews.interval > 0),
        last = MAX(?4, reviews.last + 1)
      WHERE ?6 IS NULL OR reviews.last = ?6
      RETURNING id`).bind(known ? now + DAY : now + 60_000, known ? 1 : 0, known ? 1 : 0, now, id, seen),
    db.prepare('SELECT r.due, r.interval, r.last FROM sentences s LEFT JOIN reviews r ON r.id = s.id WHERE s.id = ?').bind(id),
  ]);
  const row = read.results[0] as { due: number | null; interval: number | null; last: number | null } | undefined;
  if (!row) return c.json({ error: 'not_found' }, 404);
  return c.json({ id, due: row.due, interval: row.interval, last: row.last, applied: write.results.length > 0 });
});
