// Uploads translated sentences to D1: only rows whose content changed since the last upload,
// at most MAX_ROWS per day (free plan: 100k written rows/day). Usage:
//   bun pipeline/export.ts            # write data/upload.sql and print what it would upload
//   bun pipeline/export.ts --apply    # also run it against remote D1 and record it as uploaded
import { Database } from 'bun:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { LEVELS, TYPES } from './llm';

const MAX_ROWS = Number(process.env.MAX_ROWS ?? 40_000);
const ROWS_PER_INSERT = 40;
const apply = process.argv.includes('--apply');

const db = new Database('data/llm.sqlite');
db.run('PRAGMA busy_timeout=10000');
db.run('CREATE TABLE IF NOT EXISTS uploaded(id INTEGER PRIMARY KEY, hash TEXT NOT NULL, at TEXT NOT NULL)');
db.run('CREATE TABLE IF NOT EXISTS upload_log(at TEXT, rows INTEGER)');
const results = new Map((db.query('SELECT id, level, type, literal, colloquial FROM results').all() as any[]).map(r => [r.id, r]));
const uploaded = new Map((db.query('SELECT id, hash FROM uploaded').all() as { id: number; hash: string }[]).map(r => [r.id, r.hash]));
const today = new Date().toISOString().slice(0, 10);
const usedToday = (db.query('SELECT COALESCE(SUM(rows),0) n FROM upload_log WHERE at LIKE ?').get(`${today}%`) as { n: number }).n;

type S = { id: number; tr: string; words: number; occ: [number, number, number][] };
const sentences: S[] = readFileSync('data/sentences.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l));

const rows: { id: number; values: (string | number)[]; hash: string; changed: boolean; level: string; type: string; eps: number[] }[] = [];
const levels: Record<string, number> = {}, types: Record<string, number> = {}, episodes: Record<number, number> = {};
for (const s of sentences) {
  const r = results.get(s.id);
  if (!r) continue;
  // Validate the whole import before writing any of it.
  if (!LEVELS.includes(r.level) || !TYPES.includes(r.type) || !r.literal || !r.colloquial || !s.tr || !s.occ.length) throw new Error(`invalid row ${s.id}`);
  const eps = [...new Set(s.occ.map(o => o[0]))].sort((a, b) => a - b);
  const values = [s.id, s.tr, r.literal, r.colloquial, r.level, r.type, s.words, s.occ.length, JSON.stringify(eps), JSON.stringify(s.occ.slice(0, 20))];
  const hash = new Bun.CryptoHasher('sha1').update(JSON.stringify(values)).digest('hex');
  rows.push({ id: s.id, values, hash, changed: uploaded.get(s.id) !== hash, level: r.level, type: r.type, eps });
}
const budget = Math.max(0, MAX_ROWS - usedToday - 10);
const changed = rows.filter(r => r.changed);
const batch = changed.slice(0, budget);
// Meta counts only rows that will be in D1 after this upload (a redone row counts at its new level even before it uploads),
// so the episode filter never lists episodes whose rows are still waiting for a later day's budget.
const inBatch = new Set(batch.map(r => r.id));
for (const r of rows) {
  if (!uploaded.has(r.id) && !inBatch.has(r.id)) continue;
  levels[r.level] = (levels[r.level] ?? 0) + 1;
  types[r.type] = (types[r.type] ?? 0) + 1;
  for (const e of r.eps) episodes[e] = (episodes[e] ?? 0) + 1;
}
const total = Object.values(levels).reduce((a, b) => a + b, 0);
const lit = (v: string | number) => (typeof v === 'number' ? String(v) : `'${v.replace(/'/g, "''")}'`);
const sql: string[] = [];
for (let i = 0; i < batch.length; i += ROWS_PER_INSERT)
  sql.push(`INSERT OR REPLACE INTO sentences (id, tr, literal, colloquial, level, type, words, n_occ, eps, occ) VALUES\n${batch.slice(i, i + ROWS_PER_INSERT).map(r => `(${r.values.map(lit).join(',')})`).join(',\n')};`);
const meta = { levels, types, total, episodes: Object.entries(episodes).map(([e, n]) => [Number(e), n]).sort((a, b) => a[0] - b[0]), updated: new Date().toISOString() };
sql.push(`INSERT OR REPLACE INTO meta (key, value) VALUES ${Object.entries(meta).map(([k, v]) => `(${lit(k)}, ${lit(JSON.stringify(v))})`).join(', ')};`);
writeFileSync('data/upload.sql', sql.join('\n'));
console.log(JSON.stringify({ translated: rows.length, inD1AfterUpload: total, changed: changed.length, uploadingNow: batch.length, usedToday, levels }));

if (apply && batch.length) {
  const proc = Bun.spawnSync(['bunx', 'wrangler', 'd1', 'execute', 'cumle', '--remote', '--yes', '--file', 'data/upload.sql'], { stdout: 'pipe', stderr: 'pipe' });
  writeFileSync('data/upload.log', proc.stdout.toString() + proc.stderr.toString());
  if (proc.exitCode !== 0) { console.error('wrangler failed; see data/upload.log'); process.exit(1); }
  const at = new Date().toISOString();
  const mark = db.prepare('INSERT OR REPLACE INTO uploaded VALUES (?,?,?)');
  db.transaction(() => { for (const r of batch) mark.run(r.id, r.hash, at); db.run('INSERT INTO upload_log VALUES (?,?)', [at, batch.length + 1]); })();
  console.log(`uploaded ${batch.length} rows${batch.length < changed.length ? `; ${changed.length - batch.length} left for tomorrow` : ''}`);
}
