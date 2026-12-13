// HTTP API routes for metadata, smart i+1 cards, reviews, episodes, sprints, inline edits, and chat.
import { Hono } from 'hono';
import { handleChat } from './chat';
import type { AppEnv } from './env';
import { detectGrammarTags, isGrammarTag, type BreakdownEntry, type GrammarTagId } from '../shared/grammar';
import { buildSprintQuestion, isSprintMode, SPRINT_MODES, type SprintCardInput, type SprintQuestion } from '../shared/sprint';
import { extractLemmas, normalizeLemma, rankSmartPool, type SmartCandidate } from '../shared/vocab';
import { pieces } from '../shared/words';

// == Constants & query helpers ==================================================================

export const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
export const TYPES = ['statement', 'question', 'imperative', 'exclamation', 'interjection', 'fragment'];
// Length buckets as stored in card_index.len: short is 1 to 4 words, medium 5 to 9, long 10 or more.
const LENGTHS: Record<string, { bucket: number; words: [number, number] }> = {
  short: { bucket: 0, words: [1, 4] },
  medium: { bucket: 1, words: [5, 9] },
  long: { bucket: 2, words: [10, 1_000_000] },
};
const DAY = 86_400_000;
const HASH_MAX = 4_503_599_627_370_495;

type Row = {
  id: number;
  tr: string;
  literal: string;
  colloquial: string;
  level: string;
  type: string;
  words: number;
  n_occ: number;
  eps: string;
  occ: string;
  breakdown: string | null;
  due: number | null;
  interval: number | null;
  reps: number | null;
  last: number | null;
  sv_lemmas?: string | null;
};

const COLS = 's.id, s.tr, s.literal, s.colloquial, s.level, s.type, s.words, s.n_occ, s.eps, s.occ, s.breakdown';

function breakdown(json: string | null): BreakdownEntry[] | null {
  if (!json) return null;
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) && v.every(e => e && typeof e.w === 'string') ? (v as BreakdownEntry[]) : null;
  } catch {
    return null;
  }
}

function rowLemmas(bd: BreakdownEntry[] | null, svLemmas?: string | null): string[] {
  if (svLemmas) {
    try {
      const parsed = JSON.parse(svLemmas) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
    } catch { /* fall back to breakdown */ }
  }
  return extractLemmas(bd);
}

const card = (r: Row, knownSet?: ReadonlySet<string>, preferredEp?: number) => {
  const bd = breakdown(r.breakdown);
  const eps = JSON.parse(r.eps) as number[];
  const occ = JSON.parse(r.occ) as ([number, number, number] | [number, number, number, number])[];
  if (preferredEp != null) {
    occ.sort((a, b) => (a[0] === preferredEp ? 0 : 1) - (b[0] === preferredEp ? 0 : 1));
  }
  const extra = knownSet ? (() => {
    const lemmas = rowLemmas(bd, r.sv_lemmas);
    const unknownLemmas = lemmas.filter(l => !knownSet.has(l));
    return { unknownLemmas, knownCount: lemmas.length - unknownLemmas.length };
  })() : {};
  return {
    id: r.id,
    tr: r.tr,
    literal: r.literal,
    colloquial: r.colloquial,
    level: r.level,
    type: r.type,
    words: r.words,
    n_occ: r.n_occ,
    eps,
    occ,
    breakdown: bd,
    tags: detectGrammarTags(r.tr, bd),
    ...extra,
    review: r.due == null ? null : { due: r.due, interval: r.interval, reps: r.reps, last: r.last },
  };
};

const list = (v: string | undefined, allowed: string[]) => {
  const items = (v ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (items.some(i => !allowed.includes(i))) throw new BadRequest();
  return items.length ? items : allowed;
};

function parseExclude(v: string | undefined): number[] {
  if (!v) return [];
  const raw = v.split(',').map(s => s.trim()).filter(Boolean);
  if (raw.length > 60) throw new BadRequest();
  const ids: number[] = [];
  for (const s of raw) {
    if (!/^\d{1,16}$/.test(s)) throw new BadRequest();
    const n = Number(s);
    if (!Number.isSafeInteger(n)) throw new BadRequest();
    ids.push(n);
  }
  return ids;
}

const marks = (n: number) => Array(n).fill('?').join(',');
class BadRequest extends Error {}

async function loadKnownLemmas(db: D1Database): Promise<Set<string>> {
  const res = await db.prepare('SELECT lemma FROM known_lemmas').all<{ lemma: string }>();
  return new Set(res.results.map(r => r.lemma));
}

async function loadRankMap(db: D1Database, lemmas: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!lemmas.length) return map;
  const uniq = [...new Set(lemmas)];
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < uniq.length; i += 80) {
    const chunk = uniq.slice(i, i + 80);
    stmts.push(db.prepare(`SELECT lemma, rank FROM lemma_freq WHERE lemma IN (${marks(chunk.length)})`).bind(...chunk));
  }
  const results = await db.batch(stmts);
  for (const r of results) {
    for (const row of r.results as { lemma: string; rank: number }[]) map.set(row.lemma, row.rank);
  }
  return map;
}

export const api = new Hono<AppEnv>();
api.onError((err, c) => (err instanceof BadRequest || err instanceof SyntaxError ? c.json({ error: 'invalid_request' }, 400) : c.json({ error: 'internal_error' }, 500)));

// == Metadata & study card selection ============================================================

api.get('/meta', async c => {
  const [meta, counts] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT key, value FROM meta'),
    c.env.DB.prepare('SELECT (SELECT COUNT(*) FROM reviews) AS reviewed, (SELECT COUNT(*) FROM reviews WHERE due <= ?) AS due, (SELECT COUNT(*) FROM known_lemmas) AS knownWords').bind(Date.now()),
  ]);
  const m = Object.fromEntries((meta.results as { key: string; value: string }[]).map(r => [r.key, JSON.parse(r.value)]));
  const n = counts.results[0] as { reviewed: number; due: number; knownWords: number };
  return c.json({
    episodes: m.episodes ?? [],
    levels: m.levels ?? {},
    types: m.types ?? {},
    tags: m.tags ?? {},
    media: m.media ?? null,
    total: m.total ?? 0,
    updated: m.updated ?? null,
    reviewed: n.reviewed,
    due: n.due,
    knownWords: n.knownWords,
  });
});

api.get('/cards', async c => {
  const q = (k: string) => c.req.query(k);
  const levels = list(q('levels'), LEVELS), types = list(q('types'), TYPES);
  const ep = q('ep'), len = q('len'), after = q('after'), tag = q('tag'), maxEp = q('maxEp'), sort = q('sort') ?? 'shuffle';
  const limit = Math.min(Math.max(Number(q('limit') ?? 20) || 20, 1), 50);
  if (ep !== undefined && !/^[1-9]\d{0,2}$/.test(ep)) throw new BadRequest();
  if (maxEp !== undefined && !/^[1-9]\d{0,2}$/.test(maxEp)) throw new BadRequest();
  if (len !== undefined && !LENGTHS[len]) throw new BadRequest();
  if (after !== undefined && !(/^\d{1,16}$/.test(after) && Number.isSafeInteger(Number(after)))) throw new BadRequest();
  if (tag !== undefined && !isGrammarTag(tag)) throw new BadRequest();
  if (sort !== 'shuffle' && sort !== 'smart') throw new BadRequest();
  const excludeIds = parseExclude(q('exclude'));

  const db = c.env.DB, now = Date.now(), epKey = Number(ep ?? 0), maxEpNum = maxEp && !ep ? Number(maxEp) : null;
  const cursor = Number(after ?? 0);
  const excludeSet = new Set(excludeIds);
  const knownSet = sort === 'smart' ? await loadKnownLemmas(db) : undefined;

  if (tag) {
    const tagCond = `st.tag = ? AND st.level IN (${marks(levels.length)}) AND st.type IN (${marks(types.length)})${len ? ' AND st.len = ?' : ''}${maxEpNum ? ' AND st.min_ep <= ?' : ''}`;
    const tagBinds: (string | number)[] = [tag, ...levels, ...types, ...(len ? [LENGTHS[len].bucket] : []), ...(maxEpNum ? [maxEpNum] : [])];
    const epCond = ep ? ' AND EXISTS (SELECT 1 FROM json_each(s.eps) WHERE value = ?)' : '';
    const epBinds = ep ? [epKey] : [];
    const dueFrom = `FROM reviews r INDEXED BY reviews_due JOIN sentence_tags st ON st.id = r.id JOIN sentences s ON s.id = r.id WHERE r.due <= ? AND ${tagCond}${epCond}`;
    const countSql = ep
      ? `SELECT COUNT(*) AS matching FROM sentence_tags st JOIN sentences s ON s.id = st.id WHERE ${tagCond}${epCond}`
      : `SELECT COUNT(*) AS matching FROM sentence_tags st WHERE ${tagCond}`;

    const [countRes, due, dueCount] = await db.batch([
      db.prepare(countSql).bind(...tagBinds, ...epBinds),
      db.prepare(`SELECT ${COLS}, r.due, r.interval, r.reps, r.last ${dueFrom} ORDER BY r.due LIMIT ?`).bind(now, ...tagBinds, ...epBinds, limit),
      db.prepare(`SELECT COUNT(*) AS n ${dueFrom}`).bind(now, ...tagBinds, ...epBinds),
    ]);
    const matching = (countRes.results[0] as { matching: number }).matching;
    const cards = (due.results as Row[]).map(r => card(r, knownSet, ep ? epKey : undefined));
    const want = limit - cards.length;
    if (want > 0 && matching > 0) {
      if (sort === 'smart') {
        const poolSql = `SELECT ${COLS}, sv.lemmas AS sv_lemmas, NULL AS due, NULL AS interval, NULL AS reps, NULL AS last
          FROM sentence_tags st JOIN sentences s ON s.id = st.id LEFT JOIN sentence_vocab sv ON sv.id = st.id
          WHERE ${tagCond}${epCond} AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.id = st.id)
          ORDER BY COALESCE(sv.lemma_count, 999) ASC, COALESCE(sv.freq_score, 999999) ASC, st.id ASC
          LIMIT ?`;
        const poolRows = (await db.prepare(poolSql).bind(...tagBinds, ...epBinds, 240).all<Row>()).results.filter(r => !excludeSet.has(r.id));
        const candidates: SmartCandidate<Row>[] = poolRows.map(r => ({
          id: r.id,
          words: r.words,
          lemmas: rowLemmas(breakdown(r.breakdown), r.sv_lemmas),
          item: r,
        }));
        const kset = knownSet ?? new Set<string>();
        const unknownPool = candidates.flatMap(cand => cand.lemmas.filter(l => !kset.has(l)));
        const rankMap = await loadRankMap(db, unknownPool);
        const ranked = rankSmartPool(candidates, kset, rankMap, want);
        cards.push(...ranked.map(x => card(x.item, knownSet, ep ? epKey : undefined)));
      } else {
        const freshSql = `SELECT ${COLS}, NULL AS due, NULL AS interval, NULL AS reps, NULL AS last
          FROM sentence_tags st JOIN sentences s ON s.id = st.id
          WHERE ${tagCond}${epCond} AND st.id > ? AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.id = st.id)
          ORDER BY st.id LIMIT ?`;
        const rows = (await db.prepare(freshSql).bind(...tagBinds, ...epBinds, cursor, want).all<Row>()).results;
        cards.push(...rows.map(r => card(r, knownSet, ep ? epKey : undefined)));
      }
    }
    return c.json({ cards, due: (dueCount.results[0] as { n: number }).n, total: matching });
  }

  const cell = `level IN (${marks(levels.length)}) AND type IN (${marks(types.length)})${len ? ' AND len = ?' : ''}`;
  const cellBinds: (string | number)[] = [...levels, ...types, ...(len ? [LENGTHS[len].bucket] : [])];
  const sent = `s.level IN (${marks(levels.length)}) AND s.type IN (${marks(types.length)})${len ? ' AND s.words BETWEEN ? AND ?' : ''}${ep ? ' AND EXISTS (SELECT 1 FROM json_each(s.eps) WHERE value = ?)' : ''}${maxEpNum ? ' AND EXISTS (SELECT 1 FROM json_each(s.eps) WHERE value <= ?)' : ''}`;
  const sentBinds: (string | number)[] = [...levels, ...types, ...(len ? LENGTHS[len].words : []), ...(ep ? [epKey] : []), ...(maxEpNum ? [maxEpNum] : [])];
  const dueFrom = `FROM reviews r INDEXED BY reviews_due CROSS JOIN sentences s ON s.id = r.id WHERE r.due <= ? AND ${sent}`;

  const [counts, due, dueCount] = await db.batch([
    db.prepare(`SELECT COALESCE(SUM(n), 0) AS inEpisode, COALESCE(SUM(CASE WHEN ${cell} THEN n END), 0) AS matching FROM card_counts WHERE ep = ?`).bind(...cellBinds, epKey),
    db.prepare(`SELECT ${COLS}, r.due, r.interval, r.reps, r.last ${dueFrom} ORDER BY r.due LIMIT ?`).bind(now, ...sentBinds, limit),
    db.prepare(`SELECT COUNT(*) AS n ${dueFrom}`).bind(now, ...sentBinds),
  ]);
  const { inEpisode, matching } = counts.results[0] as { inEpisode: number; matching: number };
  const cards = (due.results as Row[]).map(r => card(r, knownSet, ep ? epKey : undefined));

  const want = limit - cards.length;
  if (want > 0 && matching > 0) {
    if (sort === 'smart') {
      let poolRows: Row[] = [];
      if (!ep && !maxEpNum) {
        // Walk precomputed frequency order (easiest/highest-frequency sentences first) when no episode constraint narrows the corpus.
        const exclClause = excludeIds.length ? ` AND sv.id NOT IN (${marks(excludeIds.length)})` : '';
        const svSql = `SELECT ${COLS}, sv.lemmas AS sv_lemmas, NULL AS due, NULL AS interval, NULL AS reps, NULL AS last
          FROM sentence_vocab sv INDEXED BY sentence_vocab_rank
          JOIN sentences s ON s.id = sv.id
          WHERE ${sent} AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.id = sv.id)${exclClause}
          ORDER BY sv.freq_score, sv.id LIMIT ?`;
        poolRows = (await db.prepare(svSql).bind(...sentBinds, ...excludeIds, 220).all<Row>()).results;
      }
      if (!poolRows.length) {
        // Targeted ep / maxEp / minimal-fixture fallback: grab a bounded cell slice and rank in JS.
        const poolLimit = maxEpNum ? 240 : 200;
        const exclClause = excludeIds.length ? ` AND i.id NOT IN (${marks(excludeIds.length)})` : '';
        const rawPool = (await db.prepare(
          `SELECT ${COLS}, sv.lemmas AS sv_lemmas, NULL AS due, NULL AS interval, NULL AS reps, NULL AS last
           FROM (SELECT id FROM card_index INDEXED BY card_index_cell WHERE ep = ? AND ${cell}${exclClause} ORDER BY id LIMIT ?) i
           CROSS JOIN sentences s ON s.id = i.id
           LEFT JOIN sentence_vocab sv ON sv.id = i.id`
        ).bind(epKey, ...cellBinds, ...excludeIds, poolLimit).all<Row>()).results;
        poolRows = maxEpNum
          ? rawPool.filter(r => (JSON.parse(r.eps) as number[]).some(e => e <= maxEpNum))
          : rawPool;
      }
      const candidates: SmartCandidate<Row>[] = poolRows
        .filter(r => !excludeSet.has(r.id))
        .map(r => ({
          id: r.id,
          words: r.words,
          lemmas: rowLemmas(breakdown(r.breakdown), r.sv_lemmas),
          item: r,
        }));
      if (candidates.length) {
        const kset = knownSet ?? new Set<string>();
        const unknownPool = candidates.flatMap(cand => cand.lemmas.filter(l => !kset.has(l)));
        const rankMap = await loadRankMap(db, unknownPool);
        const ranked = rankSmartPool(candidates, kset, rankMap, want);
        cards.push(...ranked.map(x => card(x.item, knownSet, ep ? epKey : undefined)));
      }
    } else if (maxEpNum) {
      let scanCursor = cursor;
      const collected: Row[] = [];
      const batchSize = Math.min(Math.max(want * 4, 80), 250);
      for (let round = 0; round < 4 && collected.length < want; round++) {
        const res = (await db.prepare(
          `SELECT ${COLS}, NULL AS due, NULL AS interval, NULL AS reps, NULL AS last, i.id AS scan_id
           FROM (SELECT id FROM card_index INDEXED BY card_index_cell WHERE ep = 0 AND id > ? AND ${cell} ORDER BY id LIMIT ?) i
           CROSS JOIN sentences s ON s.id = i.id
           ORDER BY i.id`
        ).bind(scanCursor, ...cellBinds, batchSize).all<Row & { scan_id: number }>()).results;
        if (!res.length) break;
        for (const r of res) {
          scanCursor = r.scan_id;
          const eps = JSON.parse(r.eps) as number[];
          if (eps.some(e => e <= maxEpNum)) {
            collected.push(r);
            if (collected.length >= want) break;
          }
        }
        if (res.length < batchSize) break;
      }
      cards.push(...collected.map(r => card(r, knownSet)));
    } else {
      const fresh = (ids: string, binds: (string | number)[]) =>
        db.prepare(`SELECT ${COLS}, NULL AS due, NULL AS interval, NULL AS reps, NULL AS last FROM (${ids}) i CROSS JOIN sentences s ON s.id = i.id ORDER BY i.id`).bind(...binds).all<Row>();
      const walkCost = Math.ceil((want * inEpisode) / matching);
      let rows: Row[] = [];
      if (walkCost < matching) {
        rows = (await fresh(`SELECT id FROM (SELECT id, level, type, len FROM card_index NOT INDEXED WHERE ep = ? AND id > ? ORDER BY id LIMIT ?) WHERE ${cell} LIMIT ?`, [epKey, cursor, walkCost * 3 + 200, ...cellBinds, want])).results;
      }
      if (rows.length < want) rows = (await fresh(`SELECT id FROM card_index INDEXED BY card_index_cell WHERE ep = ? AND id > ? AND ${cell} ORDER BY id LIMIT ?`, [epKey, cursor, ...cellBinds, want])).results;
      cards.push(...rows.map(r => card(r, knownSet, ep ? epKey : undefined)));
    }
  }
  return c.json({ cards, due: (dueCount.results[0] as { n: number }).n, total: maxEpNum ? null : matching });
});

// == Reviews & known vocabulary =================================================================

api.post('/review', async c => {
  const body = await c.req.json<{ id?: unknown; result?: unknown; seen?: unknown }>();
  if (!Number.isSafeInteger(body.id) || (body.result !== 'again' && body.result !== 'known')) throw new BadRequest();
  if (body.seen !== undefined && !(Number.isSafeInteger(body.seen) && (body.seen as number) >= 0)) throw new BadRequest();
  const id = body.id as number, known = body.result === 'known', now = Date.now(), db = c.env.DB;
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
    db.prepare('SELECT r.due, r.interval, r.last, s.breakdown FROM sentences s LEFT JOIN reviews r ON r.id = s.id WHERE s.id = ?').bind(id),
  ]);
  const row = read.results[0] as { due: number | null; interval: number | null; last: number | null; breakdown: string | null } | undefined;
  if (!row) return c.json({ error: 'not_found' }, 404);

  if (known && write.results.length > 0) {
    const lemmas = extractLemmas(breakdown(row.breakdown)).slice(0, 30);
    if (lemmas.length) {
      await db.batch(
        lemmas.map(l =>
          db.prepare('INSERT INTO known_lemmas (lemma, strength, updated) VALUES (?, 1, ?) ON CONFLICT(lemma) DO UPDATE SET strength = known_lemmas.strength + 1, updated = excluded.updated').bind(l, now)
        ),
      );
    }
  }
  const kwRes = await db.prepare('SELECT COUNT(*) AS n FROM known_lemmas').first<{ n: number }>();
  return c.json({ id, due: row.due, interval: row.interval, last: row.last, applied: write.results.length > 0, knownWords: kwRes?.n ?? 0 });
});

api.post('/lemma', async c => {
  const body = await c.req.json<{ lemma?: unknown; known?: unknown }>();
  if (typeof body.lemma !== 'string' || typeof body.known !== 'boolean') throw new BadRequest();
  const lemma = normalizeLemma(body.lemma);
  if (!lemma || lemma.length > 40) throw new BadRequest();
  const db = c.env.DB, now = Date.now();
  if (body.known) {
    await db.prepare('INSERT INTO known_lemmas (lemma, strength, updated) VALUES (?, 1, ?) ON CONFLICT(lemma) DO UPDATE SET strength = MAX(known_lemmas.strength, 1), updated = excluded.updated').bind(lemma, now).run();
  } else {
    await db.prepare('DELETE FROM known_lemmas WHERE lemma = ?').bind(lemma).run();
  }
  const kwRes = await db.prepare('SELECT COUNT(*) AS n FROM known_lemmas').first<{ n: number }>();
  return c.json({ lemma, known: body.known, knownWords: kwRes?.n ?? 0 });
});

// == Episode Reader, Pre-Watch Prep & Sprints ==================================================

api.get('/episode/:ep', async c => {
  const epRaw = c.req.param('ep');
  if (!/^[1-9]\d{0,2}$/.test(epRaw)) throw new BadRequest();
  const ep = Number(epRaw);
  if (ep < 1 || ep > 104) throw new BadRequest();
  const offset = Math.max(0, Number(c.req.query('offset') ?? 0) || 0);
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 60) || 60, 1), 120);
  const db = c.env.DB;

  const [countRes, rowsRes, knownSet] = await Promise.all([
    db.prepare('SELECT COUNT(*) AS total FROM episode_lines WHERE ep = ?').bind(ep).first<{ total: number }>(),
    db.prepare(`SELECT el.start_ms, el.end_ms, ${COLS}, r.due, r.interval, r.reps, r.last, sv.lemmas AS sv_lemmas
      FROM episode_lines el
      JOIN sentences s ON s.id = el.id
      LEFT JOIN reviews r ON r.id = el.id
      LEFT JOIN sentence_vocab sv ON sv.id = el.id
      WHERE el.ep = ?
      ORDER BY el.start_ms, el.id
      LIMIT ? OFFSET ?`).bind(ep, limit, offset).all<Row & { start_ms: number; end_ms: number }>(),
    loadKnownLemmas(db),
  ]);

  const knownInPage = new Set<string>();
  const lines = rowsRes.results.map(r => {
    const out = card(r, knownSet, ep);
    for (const l of rowLemmas(out.breakdown, r.sv_lemmas)) if (knownSet.has(l)) knownInPage.add(l);
    return { ...out, startMs: r.start_ms, endMs: r.end_ms };
  });

  return c.json({
    ep,
    total: countRes?.total ?? 0,
    offset,
    limit,
    lines,
    knownLemmas: [...knownInPage],
  });
});

api.get('/episode/:ep/prep', async c => {
  const epRaw = c.req.param('ep');
  if (!/^[1-9]\d{0,2}$/.test(epRaw)) throw new BadRequest();
  const ep = Number(epRaw);
  if (ep < 1 || ep > 104) throw new BadRequest();
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 20) || 20, 1), 40);
  const db = c.env.DB;

  const [rowsRes, knownSet] = await Promise.all([
    db.prepare(`SELECT ${COLS}, MIN(el.start_ms) AS first_ms, MIN(el.end_ms) AS first_end_ms, COUNT(*) AS ep_occ, r.due, r.interval, r.reps, r.last, sv.lemmas AS sv_lemmas
      FROM episode_lines el
      JOIN sentences s ON s.id = el.id
      LEFT JOIN reviews r ON r.id = el.id
      LEFT JOIN sentence_vocab sv ON sv.id = el.id
      WHERE el.ep = ?
      GROUP BY el.id`).bind(ep).all<Row & { first_ms: number; first_end_ms: number; ep_occ: number }>(),
    loadKnownLemmas(db),
  ]);

  let totalLines = 0;
  let totalLemmaOcc = 0;
  let knownLemmaOcc = 0;
  const unknownEpFreq = new Map<string, number>();

  const parsed = rowsRes.results.map(r => {
    totalLines += r.ep_occ;
    const bd = breakdown(r.breakdown);
    const lemmas = rowLemmas(bd, r.sv_lemmas);
    const unknown: string[] = [];
    for (const l of lemmas) {
      totalLemmaOcc += r.ep_occ;
      if (knownSet.has(l)) {
        knownLemmaOcc += r.ep_occ;
      } else {
        unknown.push(l);
        unknownEpFreq.set(l, (unknownEpFreq.get(l) ?? 0) + r.ep_occ);
      }
    }
    return { row: r, bd, lemmas, unknown };
  });

  const knownWordShare = totalLemmaOcc ? Number((knownLemmaOcc / totalLemmaOcc).toFixed(3)) : 0;

  // Focus unreviewed multi-word non-fragment sentences that teach frequent unknown words cleanly.
  const allUnrev = parsed.filter(x => x.row.due == null && x.unknown.length >= 1);
  const richUnrev = allUnrev.filter(x => x.row.words >= 2 && x.row.type !== 'fragment' && x.row.type !== 'interjection');
  const pool = richUnrev.length >= limit ? richUnrev : allUnrev;
  const scored = pool
    .map(x => {
      const bestUnknown = [...x.unknown].sort((a, b) => (unknownEpFreq.get(b) ?? 0) - (unknownEpFreq.get(a) ?? 0))[0];
      const bestFreq = unknownEpFreq.get(bestUnknown) ?? 1;
      const lenBonus = x.row.words >= 3 && x.row.words <= 8 ? 40 : x.row.words === 2 ? 15 : -20;
      const i1Bonus = x.unknown.length === 1 ? 100 : x.unknown.length === 2 ? 45 : Math.max(0, 15 - x.unknown.length * 4);
      const score = i1Bonus + Math.min(bestFreq, 20) * 6 + x.row.ep_occ * 2 + lenBonus - x.unknown.length * 5;
      return { ...x, bestUnknown, score };
    })
    .sort((a, b) => b.score - a.score || a.row.words - b.row.words || a.row.id - b.row.id);

  const chosen: typeof scored = [];
  const usedTargets = new Set<string>();
  const deferred: typeof scored = [];
  for (const x of scored) {
    if (!usedTargets.has(x.bestUnknown)) {
      usedTargets.add(x.bestUnknown);
      chosen.push(x);
      if (chosen.length >= limit) break;
    } else {
      deferred.push(x);
    }
  }
  for (const x of deferred) {
    if (chosen.length >= limit) break;
    chosen.push(x);
  }

  return c.json({
    ep,
    totalLines,
    knownWordShare,
    cards: chosen.map(x => {
      const out = card(x.row, knownSet, ep);
      if (!out.occ.some(o => o[0] === ep)) {
        out.occ.unshift([ep, x.row.first_ms, x.row.first_end_ms]);
      }
      return out;
    }),
  });
});

api.get('/sprint', async c => {
  const modeRaw = c.req.query('mode') ?? 'mixed';
  if (!isSprintMode(modeRaw)) throw new BadRequest();
  const maxEpRaw = c.req.query('maxEp');
  if (maxEpRaw !== undefined && !/^[1-9]\d{0,2}$/.test(maxEpRaw)) throw new BadRequest();
  const maxEp = maxEpRaw ? Number(maxEpRaw) : null;
  const count = Math.min(Math.max(Number(c.req.query('count') ?? 10) || 10, 5), 20);
  const db = c.env.DB;

  const pivot = Math.floor(Math.random() * HASH_MAX);
  const epClause = maxEp ? ' AND st.min_ep <= ?' : '';
  const epBind = maxEp ? [maxEp] : [];
  const modeMeta = SPRINT_MODES.find(m => m.id === modeRaw)!;
  const candidateRows: Row[] = [];

  if (modeRaw === 'cant-vs-not' || modeRaw === 'mixed') {
    const [cantHi, cantLo, negHi] = await db.batch([
      db.prepare(`SELECT ${COLS} FROM sentence_tags st JOIN sentences s ON s.id = st.id WHERE st.tag = 'cant-eme' AND st.len IN (0, 1) AND st.id >= ?${epClause} ORDER BY st.id LIMIT 18`).bind(pivot, ...epBind),
      db.prepare(`SELECT ${COLS} FROM sentence_tags st JOIN sentences s ON s.id = st.id WHERE st.tag = 'cant-eme' AND st.len IN (0, 1) AND st.id < ?${epClause} ORDER BY st.id LIMIT 18`).bind(pivot, ...epBind),
      db.prepare(`SELECT ${COLS} FROM sentences s WHERE s.words BETWEEN 2 AND 7 AND s.id >= ? AND s.breakdown IS NOT NULL ORDER BY s.id LIMIT 35`).bind(pivot),
    ]);
    candidateRows.push(...(cantHi.results as Row[]), ...(cantLo.results as Row[]), ...(negHi.results as Row[]));
  }

  if (modeRaw !== 'cant-vs-not') {
    const tags = modeMeta.tags.filter(t => t !== 'cant-eme');
    if (tags.length) {
      const q1 = `SELECT ${COLS} FROM sentence_tags st JOIN sentences s ON s.id = st.id WHERE st.tag IN (${marks(tags.length)}) AND st.len IN (0, 1) AND st.id >= ?${epClause} ORDER BY st.id LIMIT 32`;
      const q2 = `SELECT ${COLS} FROM sentence_tags st JOIN sentences s ON s.id = st.id WHERE st.tag IN (${marks(tags.length)}) AND st.len IN (0, 1) AND st.id < ?${epClause} ORDER BY st.id LIMIT 32`;
      const [hi, lo] = await db.batch([
        db.prepare(q1).bind(...tags, pivot, ...epBind),
        db.prepare(q2).bind(...tags, pivot, ...epBind),
      ]);
      candidateRows.push(...(hi.results as Row[]), ...(lo.results as Row[]));
    }
  }

  // Fallback for tiny test fixtures without sentence_tags or below pivot.
  if (candidateRows.length < count * 2) {
    const extra = await db.prepare(`SELECT ${COLS} FROM sentences s WHERE s.words BETWEEN 1 AND 8 AND s.breakdown IS NOT NULL ORDER BY s.id LIMIT 80`).all<Row>();
    candidateRows.push(...extra.results);
  }

  const seenIds = new Set<number>();
  const questions: SprintQuestion[] = [];
  let seed = pivot % 997;

  // Interleave rows deterministically from pivot so modes don't cluster all identical tags together.
  const uniqueRows = candidateRows.filter(r => {
    if (seenIds.has(r.id)) return false;
    if (maxEp) {
      const eps = JSON.parse(r.eps) as number[];
      if (!eps.some(e => e <= maxEp)) return false;
    }
    seenIds.add(r.id);
    return true;
  });

  // Shuffle deterministically using a linear step.
  for (let i = uniqueRows.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [uniqueRows[i], uniqueRows[j]] = [uniqueRows[j], uniqueRows[i]];
  }

  for (const r of uniqueRows) {
    const input: SprintCardInput = {
      id: r.id,
      tr: r.tr,
      colloquial: r.colloquial,
      literal: r.literal,
      occ: JSON.parse(r.occ) as ([number, number, number] | [number, number, number, number])[],
      breakdown: breakdown(r.breakdown),
    };
    const q = buildSprintQuestion(input, modeRaw, seed++);
    if (!q) continue;
    questions.push(q);
    if (questions.length >= count) break;
  }

  return c.json({ mode: modeRaw, questions });
});

// == Inline card editing & deletion =============================================================

function parseCardId(raw: string): number {
  if (!/^\d{1,16}$/.test(raw)) throw new BadRequest();
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new BadRequest();
  return id;
}

function parseTextPatch(raw: unknown): string {
  if (typeof raw !== 'string') throw new BadRequest();
  const s = raw.trim();
  if (!s || s.length > 500) throw new BadRequest();
  return s;
}

function parseBreakdownPatch(raw: unknown): BreakdownEntry[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length > 100) throw new BadRequest();
  const out: BreakdownEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new BadRequest();
    const rec = item as Record<string, unknown>;
    if (typeof rec.w !== 'string') throw new BadRequest();
    const w = rec.w.trim();
    if (!w || w.length > 120) throw new BadRequest();
    const entry: BreakdownEntry = { w };
    for (const k of ['base', 'meaning', 'parts'] as const) {
      if (rec[k] !== undefined && rec[k] !== null) {
        if (typeof rec[k] !== 'string') throw new BadRequest();
        const s = (rec[k] as string).trim();
        if (s.length > 240) throw new BadRequest();
        if (s) entry[k] = s;
      }
    }
    out.push(entry);
  }
  return out.length ? out : null;
}

async function adjustMetaCounts(
  db: D1Database,
  opts: { totalDelta?: number; oldLevel?: string; newLevel?: string; oldType?: string; newType?: string },
) {
  const keys: string[] = [];
  if (opts.totalDelta) keys.push('total');
  if (opts.oldLevel !== opts.newLevel) keys.push('levels');
  if (opts.oldType !== opts.newType) keys.push('types');
  if (!keys.length) return;

  const res = await db
    .prepare(`SELECT key, value FROM meta WHERE key IN (${marks(keys.length)})`)
    .bind(...keys)
    .all<{ key: string; value: string }>();
  const stmts: D1PreparedStatement[] = [];
  for (const r of res.results) {
    try {
      const val = JSON.parse(r.value);
      if (r.key === 'total' && typeof val === 'number' && opts.totalDelta) {
        stmts.push(db.prepare("UPDATE meta SET value = ? WHERE key = 'total'").bind(JSON.stringify(Math.max(0, val + opts.totalDelta))));
      } else if (r.key === 'levels' && val && typeof val === 'object' && !Array.isArray(val) && opts.oldLevel !== opts.newLevel) {
        const rec = { ...(val as Record<string, number>) };
        if (opts.oldLevel) rec[opts.oldLevel] = Math.max(0, (rec[opts.oldLevel] ?? 0) - 1);
        if (opts.newLevel) rec[opts.newLevel] = (rec[opts.newLevel] ?? 0) + 1;
        stmts.push(db.prepare("UPDATE meta SET value = ? WHERE key = 'levels'").bind(JSON.stringify(rec)));
      } else if (r.key === 'types' && val && typeof val === 'object' && !Array.isArray(val) && opts.oldType !== opts.newType) {
        const rec = { ...(val as Record<string, number>) };
        if (opts.oldType) rec[opts.oldType] = Math.max(0, (rec[opts.oldType] ?? 0) - 1);
        if (opts.newType) rec[opts.newType] = (rec[opts.newType] ?? 0) + 1;
        stmts.push(db.prepare("UPDATE meta SET value = ? WHERE key = 'types'").bind(JSON.stringify(rec)));
      }
    } catch { /* ignore malformed meta */ }
  }
  if (stmts.length) await db.batch(stmts);
}

api.patch('/cards/:id', async c => {
  const id = parseCardId(c.req.param('id'));
  const body = await c.req.json<Record<string, unknown>>();
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequest();

  const keys = ['tr', 'colloquial', 'literal', 'level', 'type', 'breakdown'] as const;
  if (!keys.some(k => body[k] !== undefined)) throw new BadRequest();

  const db = c.env.DB;
  const existing = await db.prepare(`SELECT ${COLS} FROM sentences s WHERE s.id = ?`).bind(id).first<Row>();
  if (!existing) return c.json({ error: 'not_found' }, 404);

  const nextTr = body.tr !== undefined ? parseTextPatch(body.tr) : existing.tr;
  const nextWords = pieces(nextTr).filter(p => p.word).length;
  if (nextWords < 1) throw new BadRequest();
  const nextColloquial = body.colloquial !== undefined ? parseTextPatch(body.colloquial) : existing.colloquial;
  const nextLiteral = body.literal !== undefined ? parseTextPatch(body.literal) : existing.literal;

  let nextLevel = existing.level;
  if (body.level !== undefined) {
    if (typeof body.level !== 'string' || !LEVELS.includes(body.level)) throw new BadRequest();
    nextLevel = body.level;
  }
  let nextType = existing.type;
  if (body.type !== undefined) {
    if (typeof body.type !== 'string' || !TYPES.includes(body.type)) throw new BadRequest();
    nextType = body.type;
  }
  const nextBd = body.breakdown !== undefined ? parseBreakdownPatch(body.breakdown) : breakdown(existing.breakdown);
  const nextBdJson = nextBd ? JSON.stringify(nextBd) : null;

  const eps = JSON.parse(existing.eps) as number[];
  const minEp = eps.length ? Math.min(...eps) : 1;
  const nextLen = (nextWords > 4 ? 1 : 0) + (nextWords > 9 ? 1 : 0);
  const nextTags = detectGrammarTags(nextTr, nextBd);
  const lemmas = extractLemmas(nextBd);
  const rankMap = lemmas.length ? await loadRankMap(db, lemmas) : new Map<string, number>();

  const stmts: D1PreparedStatement[] = [
    db.prepare('UPDATE sentences SET tr = ?, literal = ?, colloquial = ?, level = ?, type = ?, words = ?, breakdown = ? WHERE id = ?')
      .bind(nextTr, nextLiteral, nextColloquial, nextLevel, nextType, nextWords, nextBdJson, id),
    db.prepare('DELETE FROM sentence_tags WHERE id = ?').bind(id),
    ...nextTags.map(tag =>
      db.prepare('INSERT INTO sentence_tags (tag, id, level, type, len, min_ep) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(tag, id, nextLevel, nextType, nextLen, minEp),
    ),
  ];

  if (lemmas.length) {
    let maxRank = 1;
    let sumRank = 0;
    for (const l of lemmas) {
      const r = rankMap.get(l) ?? 999_999;
      if (r > maxRank) maxRank = r;
      sumRank += r;
    }
    const freqScore = Math.round((sumRank / lemmas.length) * (1 + lemmas.length * 0.25));
    stmts.push(
      db.prepare('INSERT OR REPLACE INTO sentence_vocab (id, lemmas, lemma_count, max_rank, freq_score) VALUES (?, ?, ?, ?, ?)')
        .bind(id, JSON.stringify(lemmas), lemmas.length, maxRank, freqScore),
    );
  } else {
    stmts.push(db.prepare('DELETE FROM sentence_vocab WHERE id = ?').bind(id));
  }

  await db.batch(stmts);
  await adjustMetaCounts(db, { oldLevel: existing.level, newLevel: nextLevel, oldType: existing.type, newType: nextType });

  const [updatedRow, knownSet] = await Promise.all([
    db.prepare(`SELECT ${COLS}, r.due, r.interval, r.reps, r.last, sv.lemmas AS sv_lemmas
      FROM sentences s
      LEFT JOIN reviews r ON r.id = s.id
      LEFT JOIN sentence_vocab sv ON sv.id = s.id
      WHERE s.id = ?`).bind(id).first<Row>(),
    loadKnownLemmas(db),
  ]);
  if (!updatedRow) return c.json({ error: 'not_found' }, 404);
  return c.json({ card: card(updatedRow, knownSet) });
});

api.delete('/cards/:id', async c => {
  const id = parseCardId(c.req.param('id'));
  const db = c.env.DB;
  const existing = await db.prepare('SELECT id, level, type FROM sentences WHERE id = ?').bind(id).first<{ id: number; level: string; type: string }>();
  if (!existing) return c.json({ error: 'not_found' }, 404);

  // Delete sentences first so reviews_after_delete never re-inserts into card_index.
  await db.batch([
    db.prepare('DELETE FROM sentences WHERE id = ?').bind(id),
    db.prepare('DELETE FROM reviews WHERE id = ?').bind(id),
  ]);
  await adjustMetaCounts(db, { totalDelta: -1, oldLevel: existing.level, oldType: existing.type });
  return c.json({ ok: true, id });
});

api.post('/chat', handleChat);
