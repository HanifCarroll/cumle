// Computes canonical grammar tags for all uploaded sentences and writes chunked SQL files (or applies them to remote D1).
// Usage:
//   bun pipeline/export-tags.ts [--data data]           # compute stats, print samples, write <data>/tag-chunks/upload-tags-*.sql
//   bun pipeline/export-tags.ts [--data data] --apply   # check sentence_tags exists remotely, clear & upload chunks
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectGrammarTags, GRAMMAR_TAG_IDS, type BreakdownEntry } from '../src/grammar';
import { isLowQualityCard } from '../src/card-quality';
import type { Sentence } from './plan';
import { lit } from './sql';

type RawSentence = Sentence & { words: number };

export type D1Exec = (args: string[]) => { exitCode: number; out: string };
const wrangler: D1Exec = args => {
  const p = Bun.spawnSync(['bunx', 'wrangler', 'd1', 'execute', 'cumle', '--remote', ...args], { stdout: 'pipe', stderr: 'pipe' });
  return { exitCode: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};

const TABLE_CHECK = "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sentence_tags'";
const CHUNK_ROWS = 15_000;
const STMT_ROWS = 100;

export function exportTags(opts: { data: string; apply: boolean; d1?: D1Exec; log?: (s: string) => void }): number {
  const { data, apply, d1 = wrangler, log = console.log } = opts;
  if (apply) {
    const chk = d1(['--json', '--command', TABLE_CHECK]);
    if (chk.exitCode !== 0) { log(`table check failed: ${chk.out.slice(-300)}`); return 1; }
    const n = JSON.parse(chk.out.slice(chk.out.indexOf('[')))?.[0]?.results?.[0]?.n;
    if (typeof n !== 'number' || n < 1) {
      log('remote D1 has no sentence_tags table yet (apply migration 0004 first)');
      return 1;
    }
  }

  const db = new Database(join(data, 'llm.sqlite'));
  const levels = new Map((db.query('SELECT id, level FROM results').all() as { id: number; level: string }[]).map(r => [r.id, r.level]));
  const types = new Map((db.query('SELECT id, type FROM results').all() as { id: number; type: string }[]).map(r => [r.id, r.type]));
  const colloquials = new Map((db.query('SELECT id, colloquial FROM results').all() as { id: number; colloquial: string }[]).map(r => [r.id, r.colloquial]));
  const uploadedIds = new Set((db.query('SELECT id FROM uploaded').all() as { id: number }[]).map(r => r.id));
  const breakdowns = new Map((db.query('SELECT id, words FROM breakdowns').all() as { id: number; words: string }[]).map(r => [r.id, r.words]));

  const all: RawSentence[] = readFileSync(join(data, 'sentences.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l));

  const tagCounts: Record<string, number> = Object.fromEntries(GRAMMAR_TAG_IDS.map(id => [id, 0]));
  const tagA1A2: Record<string, number> = Object.fromEntries(GRAMMAR_TAG_IDS.map(id => [id, 0]));
  const samples: Record<string, string[]> = Object.fromEntries(GRAMMAR_TAG_IDS.map(id => [id, []]));
  const rows: [string, number, string, string, number, number][] = [];

  for (const s of all) {
    if (!uploadedIds.has(s.id)) continue;
    const level = levels.get(s.id);
    const type = types.get(s.id);
    if (!level || !type) continue;
    const bdRaw = breakdowns.get(s.id);
    let bd: BreakdownEntry[] | null = null;
    if (bdRaw) {
      try { bd = JSON.parse(bdRaw) as BreakdownEntry[]; } catch { bd = null; }
    }
    if (isLowQualityCard(s.tr, type, colloquials.get(s.id) ?? '', bd)) continue;
    const tags = detectGrammarTags(s.tr, bd);
    if (!tags.length) continue;
    const len = (s.words > 4 ? 1 : 0) + (s.words > 9 ? 1 : 0);
    const minEp = Math.min(...s.occ.map(o => o[0]));
    for (const t of tags) {
      tagCounts[t]++;
      if (level === 'A1' || level === 'A2') tagA1A2[t]++;
      if (samples[t].length < 3 && (level === 'A1' || level === 'A2')) samples[t].push(`[${level}/${s.words}w] ${s.tr}`);
      rows.push([t, s.id, level, type, len, minEp]);
    }
  }

  for (const t of GRAMMAR_TAG_IDS) {
    log(`${t.padEnd(18)} total=${String(tagCounts[t]).padStart(6)}  A1/A2=${String(tagA1A2[t]).padStart(6)}  samples: ${samples[t].join(' | ')}`);
  }
  log(`total tag rows: ${rows.length}`);

  const outDir = join(data, 'tag-chunks');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const files: string[] = [];
  for (let i = 0; i < rows.length; i += CHUNK_ROWS) {
    const chunk = rows.slice(i, i + CHUNK_ROWS);
    const stmts: string[] = [];
    for (let j = 0; j < chunk.length; j += STMT_ROWS) {
      const part = chunk.slice(j, j + STMT_ROWS);
      const vals = part.map(([tag, id, level, type, len, minEp]) =>
        `(${lit(tag)},${id},${lit(level)},${lit(type)},${len},${minEp})`
      ).join(',\n');
      stmts.push(`INSERT OR REPLACE INTO sentence_tags (tag, id, level, type, len, min_ep) VALUES\n${vals};`);
    }
    if (i + CHUNK_ROWS >= rows.length) {
      stmts.push(`INSERT OR REPLACE INTO meta (key, value) VALUES ('tags', ${lit(JSON.stringify(tagCounts))});`);
    }
    const file = join(outDir, `upload-tags-${String(files.length).padStart(3, '0')}.sql`);
    writeFileSync(file, stmts.join('\n') + '\n');
    files.push(file);
  }
  if (!rows.length) {
    const file = join(outDir, 'upload-tags-000.sql');
    writeFileSync(file, `INSERT OR REPLACE INTO meta (key, value) VALUES ('tags', ${lit(JSON.stringify(tagCounts))});\n`);
    files.push(file);
  }
  log(`wrote ${files.length} chunk files to ${outDir}`);
  if (!apply) return 0;

  const del = d1(['--yes', '--command', 'DELETE FROM sentence_tags;']);
  if (del.exitCode !== 0) { log(`clear failed: ${del.out.slice(-300)}`); return 1; }
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i > 0) Bun.sleepSync(2500);
    let r = d1(['--yes', '--file', f]);
    for (let attempt = 1; attempt <= 3 && r.exitCode !== 0 && /long-running import/i.test(r.out); attempt++) {
      log(`chunk ${i + 1}/${files.length} waiting 5s for D1 import slot (retry ${attempt}/3)`);
      Bun.sleepSync(5000);
      r = d1(['--yes', '--file', f]);
    }
    if (r.exitCode !== 0) { log(`chunk ${i + 1}/${files.length} (${f}) failed: ${r.out.slice(-400)}`); return 1; }
    log(`applied chunk ${i + 1}/${files.length}`);
  }
  return 0;
}

if (import.meta.main) {
  const i = process.argv.indexOf('--data');
  const data = i > 0 ? process.argv[i + 1] : 'data';
  process.exit(exportTags({ data, apply: process.argv.includes('--apply') }));
}
