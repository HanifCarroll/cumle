// Uploads word breakdowns to D1 sentences.breakdown: only rows whose breakdown changed since its last upload, A1 first,
// at most MAX_ROWS per run (Workers Paid has no daily D1 write limit; the cap keeps files small). Usage:
//   bun pipeline/export-breakdown.ts [--data data]           # write <data>/upload-breakdown.sql and print what it would upload
//   bun pipeline/export-breakdown.ts [--data data] --apply   # first check remote D1 has the column, then apply and record it
// The breakdown column comes from the redesign branch's migration; until it is on remote D1, --apply logs that and exits 0.
import { Database } from 'bun:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sentence } from './plan';
import { changedBreakdowns, COLUMN_CHECK, hasBreakdownColumn, updateBreakdown } from './sql';
import { levelOrder } from './words';

export type D1Exec = (args: string[]) => { exitCode: number; out: string };
const wrangler: D1Exec = args => {
  const p = Bun.spawnSync(['bunx', 'wrangler', 'd1', 'execute', 'cumle', '--remote', ...args], { stdout: 'pipe', stderr: 'pipe' });
  return { exitCode: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};

export function exportBreakdown(opts: { data: string; apply: boolean; maxRows: number; d1?: D1Exec; log?: (s: string) => void }): number {
  const { data, apply, maxRows, d1 = wrangler, log = console.log } = opts;
  if (apply) {
    const r = d1(['--json', '--command', COLUMN_CHECK]);
    if (r.exitCode !== 0) { log(`column check failed: ${r.out.slice(-300)}`); return 1; }
    if (!hasBreakdownColumn(r.out.slice(r.out.indexOf('[')))) { log('remote sentences has no breakdown column yet (redesign migration not applied); nothing uploaded'); return 0; }
  }
  const db = new Database(join(data, 'llm.sqlite'));
  db.run('PRAGMA busy_timeout=10000');
  db.run('CREATE TABLE IF NOT EXISTS breakdowns(id INTEGER PRIMARY KEY, words TEXT NOT NULL, model TEXT NOT NULL, batch TEXT NOT NULL, at TEXT NOT NULL)');
  db.run('CREATE TABLE IF NOT EXISTS uploaded_breakdown(id INTEGER PRIMARY KEY, hash TEXT NOT NULL, at TEXT NOT NULL)');
  // A breakdown only uploads with its sentence in D1, which export.ts records in uploaded.
  db.run('CREATE TABLE IF NOT EXISTS uploaded(id INTEGER PRIMARY KEY, hash TEXT NOT NULL, at TEXT NOT NULL)');
  const words = new Map((db.query('SELECT b.id, b.words FROM breakdowns b JOIN uploaded u ON u.id = b.id').all() as { id: number; words: string }[]).map(r => [r.id, r.words]));
  const levels = new Map((db.query('SELECT id, level FROM results').all() as { id: number; level: string }[]).map(r => [r.id, r.level]));
  const uploaded = new Map((db.query('SELECT id, hash FROM uploaded_breakdown').all() as { id: number; hash: string }[]).map(r => [r.id, r.hash]));
  const all: Sentence[] = readFileSync(join(data, 'sentences.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const batch = changedBreakdowns(levelOrder(all, levels).map(s => s.id), words, uploaded, maxRows);
  const file = join(data, 'upload-breakdown.sql');
  writeFileSync(file, batch.map(updateBreakdown).join('\n'));
  log(JSON.stringify({ breakdowns: words.size, uploaded: uploaded.size, uploadingNow: batch.length, file }));
  if (!apply || !batch.length) return 0;
  const r = d1(['--yes', '--file', file]);
  writeFileSync(join(data, 'upload-breakdown.log'), r.out);
  if (r.exitCode !== 0) { log('wrangler failed; see upload-breakdown.log'); return 1; }
  const at = new Date().toISOString();
  const mark = db.prepare('INSERT OR REPLACE INTO uploaded_breakdown VALUES (?,?,?)');
  db.transaction(() => { for (const x of batch) mark.run(x.id, x.hash, at); })();
  log(`uploaded ${batch.length} breakdowns`);
  return 0;
}

if (import.meta.main) {
  const i = process.argv.indexOf('--data');
  process.exit(exportBreakdown({ data: i > 0 ? process.argv[i + 1] : 'data', apply: process.argv.includes('--apply'), maxRows: Number(process.env.MAX_ROWS ?? 50_000) }));
}
