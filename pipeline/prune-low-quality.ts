// Identifies and removes low-quality cards (fillers, repeated stutters, cut-off fragments, bare pronouns) from D1.
// Usage:
//   bun pipeline/prune-low-quality.ts [--data data]           # dry run: write data/pruned-ids.json & data/prune-chunks/*.sql
//   bun pipeline/prune-low-quality.ts [--data data] --apply   # delete flagged rows from remote D1, update meta, verify invariants
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lowQualityReason } from '../src/card-quality';
import { detectGrammarTags, GRAMMAR_TAG_IDS, type BreakdownEntry } from '../src/grammar';
import type { Sentence } from './plan';
import { lit } from './sql';

type RawSentence = Sentence & { words: number };

export type D1Exec = (args: string[]) => { exitCode: number; out: string };
const wrangler: D1Exec = args => {
  const p = Bun.spawnSync(['bunx', 'wrangler', 'd1', 'execute', 'cumle', '--remote', ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, CI: '1' },
  });
  return { exitCode: p.exitCode, out: `${p.stdout.toString()}\n${p.stderr.toString()}` };
};

// Keep each PK chunk small so sentences_after_delete triggers stay well under D1's per-file CPU limit.
const CHUNK_IDS = 300;
const STMT_IDS = 100;
const PK_TABLES = ['sentences', 'reviews', 'sentence_vocab'] as const;

function tempPruneSql(ids: number[], table: 'sentence_tags' | 'episode_lines'): string {
  const stmts: string[] = ['CREATE TEMP TABLE _prune(id INTEGER PRIMARY KEY);'];
  for (let i = 0; i < ids.length; i += 500) {
    const vals = ids.slice(i, i + 500).map(id => `(${id})`).join(',');
    stmts.push(`INSERT INTO _prune (id) VALUES ${vals};`);
  }
  stmts.push(`DELETE FROM ${table} WHERE id IN (SELECT id FROM _prune);`);
  stmts.push('DROP TABLE _prune;');
  return stmts.join('\n') + '\n';
}

export function buildPruneSql(opts: { data?: string; log?: (s: string) => void } = {}) {
  const { data = 'data', log = console.log } = opts;
  const db = new Database(join(data, 'llm.sqlite'));
  const results = new Map(
    (db.query('SELECT id, level, type, colloquial FROM results').all() as { id: number; level: string; type: string; colloquial: string }[])
      .map(r => [r.id, r]),
  );
  const uploadedIds = new Set((db.query('SELECT id FROM uploaded').all() as { id: number }[]).map(r => r.id));
  const breakdowns = new Map(
    (db.query('SELECT id, words FROM breakdowns').all() as { id: number; words: string }[])
      .map(r => [r.id, r.words]),
  );

  const all: RawSentence[] = readFileSync(join(data, 'sentences.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l));

  const prunedIds: number[] = [];
  const reasonCounts: Record<string, number> = {};
  const levels: Record<string, number> = {};
  const types: Record<string, number> = {};
  const episodes: Record<number, number> = {};
  const tagCounts: Record<string, number> = Object.fromEntries(GRAMMAR_TAG_IDS.map(id => [id, 0]));
  let keptTotal = 0;

  for (const s of all) {
    if (!uploadedIds.has(s.id)) continue;
    const res = results.get(s.id);
    if (!res) continue;

    let bd: BreakdownEntry[] | null = null;
    const rawBd = breakdowns.get(s.id);
    if (rawBd) {
      try { bd = JSON.parse(rawBd) as BreakdownEntry[]; } catch { bd = null; }
    }

    const r = lowQualityReason(s.tr, res.type, res.colloquial, bd);
    if (r) {
      prunedIds.push(s.id);
      reasonCounts[r] = (reasonCounts[r] ?? 0) + 1;
      continue;
    }

    keptTotal++;
    levels[res.level] = (levels[res.level] ?? 0) + 1;
    types[res.type] = (types[res.type] ?? 0) + 1;
    const eps = [...new Set(s.occ.map(o => o[0]))];
    for (const ep of eps) episodes[ep] = (episodes[ep] ?? 0) + 1;
    for (const tag of detectGrammarTags(s.tr, bd)) tagCounts[tag]++;
  }

  prunedIds.sort((a, b) => a - b);
  writeFileSync(join(data, 'pruned-ids.json'), JSON.stringify({ total: prunedIds.length, reasonCounts, ids: prunedIds }, null, 2));

  const epList = Object.entries(episodes).map(([e, n]) => [Number(e), n]).sort((a, b) => a[0] - b[0]);
  const metaUpdates: Record<string, unknown> = {
    levels,
    types,
    total: keptTotal,
    episodes: epList,
    tags: tagCounts,
    updated: new Date().toISOString(),
  };

  const outDir = join(data, 'prune-chunks');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const files: string[] = [];
  for (let i = 0; i < prunedIds.length; i += CHUNK_IDS) {
    const chunk = prunedIds.slice(i, i + CHUNK_IDS);
    const stmts: string[] = [];
    for (let j = 0; j < chunk.length; j += STMT_IDS) {
      const idList = chunk.slice(j, j + STMT_IDS).join(',');
      for (const table of PK_TABLES) {
        stmts.push(`DELETE FROM ${table} WHERE id IN (${idList});`);
      }
    }
    const file = join(outDir, `prune-${String(files.length).padStart(3, '0')}.sql`);
    writeFileSync(file, stmts.join('\n') + '\n');
    files.push(file);
  }

  if (prunedIds.length) {
    const tagsFile = join(outDir, `prune-${String(files.length).padStart(3, '0')}-tags.sql`);
    writeFileSync(tagsFile, tempPruneSql(prunedIds, 'sentence_tags'));
    files.push(tagsFile);

    const linesFile = join(outDir, `prune-${String(files.length).padStart(3, '0')}-lines.sql`);
    writeFileSync(linesFile, tempPruneSql(prunedIds, 'episode_lines'));
    files.push(linesFile);
  }

  const metaFile = join(outDir, `prune-${String(files.length).padStart(3, '0')}-meta.sql`);
  const vals = Object.entries(metaUpdates).map(([k, v]) => `(${lit(k)}, ${lit(JSON.stringify(v))})`).join(', ');
  writeFileSync(metaFile, `DELETE FROM card_counts WHERE n <= 0;\nINSERT OR REPLACE INTO meta (key, value) VALUES ${vals};\n`);
  files.push(metaFile);

  log(`flagged ${prunedIds.length} low-quality cards (${keptTotal} kept); wrote ${files.length} SQL chunks`);
  log(`reasons: ${JSON.stringify(reasonCounts)}`);
  return { prunedIds, keptTotal, reasonCounts, files };
}

export function pruneLowQuality(opts: { data: string; apply: boolean; d1?: D1Exec; log?: (s: string) => void }): number {
  const { data, apply, d1 = wrangler, log = console.log } = opts;
  const { files, keptTotal } = buildPruneSql({ data, log });
  if (!apply) return 0;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i > 0) Bun.sleepSync(800);
    let r = d1(['--yes', '--file', f]);
    for (let attempt = 1; attempt <= 3 && r.exitCode !== 0 && /long-running import|SQLITE_BUSY/i.test(r.out); attempt++) {
      log(`chunk ${i + 1}/${files.length} busy (retry ${attempt}/3)`);
      Bun.sleepSync(4000);
      r = d1(['--yes', '--file', f]);
    }
    if (r.exitCode !== 0) {
      log(`chunk ${i + 1}/${files.length} (${f}) failed: ${r.out.slice(-400)}`);
      return 1;
    }
    log(`applied chunk ${i + 1}/${files.length}`);
  }

  const checkSql = [
    'SELECT COUNT(*) AS sentences FROM sentences;',
    'SELECT COALESCE(SUM(n), 0) AS counts_ep0 FROM card_counts WHERE ep = 0;',
    'SELECT COUNT(*) AS idx_ep0 FROM card_index WHERE ep = 0;',
    'SELECT COUNT(*) AS reviews FROM reviews;',
  ].join(' ');
  const chk = d1(['--json', '--command', checkSql]);
  if (chk.exitCode !== 0) {
    log(`invariant query failed: ${chk.out.slice(-300)}`);
    return 1;
  }
  const res = JSON.parse(chk.out.slice(chk.out.indexOf('['))) as Array<{ results: Record<string, number>[] }>;
  const sentsN = res[0]?.results?.[0]?.sentences ?? -1;
  const countsN = res[1]?.results?.[0]?.counts_ep0 ?? -1;
  const idxN = res[2]?.results?.[0]?.idx_ep0 ?? -1;
  const reviewsN = res[3]?.results?.[0]?.reviews ?? -1;
  log(`D1 check: sentences=${sentsN}, card_counts(ep=0)=${countsN}, card_index(ep=0)=${idxN}, reviews=${reviewsN}, expected_kept=${keptTotal}`);
  if (sentsN !== countsN || idxN + reviewsN !== sentsN) {
    log('D1 invariant mismatch!');
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  const i = process.argv.indexOf('--data');
  const data = i > 0 ? process.argv[i + 1] : 'data';
  process.exit(pruneLowQuality({ data, apply: process.argv.includes('--apply') }));
}
