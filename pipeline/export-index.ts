// Exports corpus lemma frequencies, sentence_vocab ranks, and episode_lines into D1 SQL chunks.
// Usage: bun run pipeline/export-index.ts [--apply | --local] [--data data]
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BreakdownEntry } from '../src/grammar';
import { isLowQualityCard } from '../src/card-quality';
import { extractLemmas } from '../src/vocab';
import { applyAlignedOcc, loadAlignedOverrides } from './export-aligned';

type RawSentence = {
  id: number;
  tr: string;
  occ: [number, number, number][];
};

const CHUNK_ROWS = 12_000;
const STMT_ROWS = 250;
const log = (m: string) => console.log(`[export-index] ${m}`);
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

function d1(remote: boolean, args: string[]) {
  const target = remote ? '--remote' : '--local';
  const r = Bun.spawnSync(['bunx', 'wrangler', 'd1', 'execute', 'cumle', target, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, CI: '1' },
  });
  return { exitCode: r.exitCode, out: `${r.stdout.toString()}\n${r.stderr.toString()}` };
}

function writeChunks(
  outDir: string,
  prefix: string,
  headerSql: string,
  rowsSql: string[],
  files: string[],
) {
  for (let i = 0; i < rowsSql.length; i += CHUNK_ROWS) {
    const chunk = rowsSql.slice(i, i + CHUNK_ROWS);
    const stmts: string[] = [];
    for (let j = 0; j < chunk.length; j += STMT_ROWS) {
      stmts.push(`${headerSql}\n${chunk.slice(j, j + STMT_ROWS).join(',\n')};`);
    }
    const file = join(outDir, `${prefix}-${String(files.length).padStart(3, '0')}.sql`);
    writeFileSync(file, stmts.join('\n') + '\n');
    files.push(file);
  }
}

export function exportIndex({ data = 'data', apply = false, local = false }: { data?: string; apply?: boolean; local?: boolean } = {}): number {
  const remote = apply && !local;
  const shouldExec = apply || local;

  if (shouldExec) {
    const chk = d1(remote, ['--json', '--command', "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('sentence_vocab','lemma_freq','known_lemmas','episode_lines');"]);
    if (chk.exitCode !== 0) { log(`table check failed: ${chk.out.slice(-300)}`); return 1; }
    const n = JSON.parse(chk.out.slice(chk.out.indexOf('[')))?.[0]?.results?.[0]?.n;
    if (n !== 4) {
      log(`D1 missing ux_v2 tables (found ${n}/4 — apply migration 0005 first)`);
      return 1;
    }
  }

  const db = new Database(join(data, 'llm.sqlite'));
  const uploadedIds = new Set((db.query('SELECT id FROM uploaded').all() as { id: number }[]).map(r => r.id));
  const breakdowns = new Map((db.query('SELECT id, words FROM breakdowns').all() as { id: number; words: string }[]).map(r => [r.id, r.words]));
  const resMeta = new Map((db.query('SELECT id, type, colloquial FROM results').all() as { id: number; type: string; colloquial: string }[]).map(r => [r.id, r]));

  const sentences: RawSentence[] = readFileSync(join(data, 'sentences.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l));

  const docCount = new Map<string, number>();
  const sentenceLemmas = new Map<number, string[]>();
  const epLineSet = new Set<string>();
  const epLineVals: string[] = [];
  const { overrides } = loadAlignedOverrides(data);

  for (const s of sentences) {
    if (!uploadedIds.has(s.id)) continue;
    let bd: BreakdownEntry[] | null = null;
    const rawBd = breakdowns.get(s.id);
    if (rawBd) {
      try { bd = JSON.parse(rawBd) as BreakdownEntry[]; } catch { bd = null; }
    }
    const rm = resMeta.get(s.id);
    if (rm && isLowQualityCard(s.tr, rm.type, rm.colloquial, bd)) continue;
    if (bd) {
      const lemmas = extractLemmas(bd);
      if (lemmas.length) {
        sentenceLemmas.set(s.id, lemmas);
        for (const l of lemmas) docCount.set(l, (docCount.get(l) ?? 0) + 1);
      }
    }
    const { occ } = applyAlignedOcc(s.id, s.occ, overrides);
    for (const [ep, startMs, endMs] of occ) {
      const k = `${ep}:${startMs}:${s.id}`;
      if (epLineSet.has(k)) continue;
      epLineSet.add(k);
      epLineVals.push(`(${ep},${startMs},${endMs},${s.id})`);
    }
  }

  const sortedLemmas = [...docCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const rankMap = new Map<string, number>();
  const freqVals: string[] = [];
  sortedLemmas.forEach(([lemma, count], i) => {
    const rank = i + 1;
    rankMap.set(lemma, rank);
    freqVals.push(`(${lit(lemma)},${rank},${count})`);
  });

  const vocabVals: string[] = [];
  for (const [id, lemmas] of sentenceLemmas) {
    let maxRank = 1;
    let sumRank = 0;
    for (const l of lemmas) {
      const r = rankMap.get(l) ?? 999_999;
      if (r > maxRank) maxRank = r;
      sumRank += r;
    }
    const avgRank = sumRank / lemmas.length;
    const freqScore = Math.round(avgRank * (1 + lemmas.length * 0.25));
    vocabVals.push(`(${id},${lit(JSON.stringify(lemmas))},${lemmas.length},${maxRank},${freqScore})`);
  }

  log(`lemmas=${freqVals.length}, sentence_vocab=${vocabVals.length}, episode_lines=${epLineVals.length}`);

  const outDir = join(data, 'index-chunks');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const files: string[] = [];
  writeChunks(outDir, 'idx', 'INSERT OR REPLACE INTO lemma_freq (lemma, rank, doc_count) VALUES', freqVals, files);
  writeChunks(outDir, 'idx', 'INSERT OR REPLACE INTO sentence_vocab (id, lemmas, lemma_count, max_rank, freq_score) VALUES', vocabVals, files);
  writeChunks(outDir, 'idx', 'INSERT OR REPLACE INTO episode_lines (ep, start_ms, end_ms, id) VALUES', epLineVals, files);

  const backfillFile = join(outDir, `idx-${String(files.length).padStart(3, '0')}.sql`);
  writeFileSync(backfillFile, `INSERT OR IGNORE INTO known_lemmas (lemma, strength, updated)
SELECT j.value, 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM reviews r
JOIN sentence_vocab sv ON sv.id = r.id
JOIN json_each(sv.lemmas) j
WHERE r.reps > 0;\n`);
  files.push(backfillFile);

  log(`wrote ${files.length} chunk files to ${outDir}`);
  if (!shouldExec) return 0;

  const clear = d1(remote, ['--yes', '--command', 'DELETE FROM lemma_freq; DELETE FROM sentence_vocab; DELETE FROM episode_lines;']);
  if (clear.exitCode !== 0) { log(`clear failed: ${clear.out.slice(-300)}`); return 1; }

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i > 0 && remote) Bun.sleepSync(2500);
    let r = d1(remote, ['--yes', '--file', f]);
    for (let attempt = 1; attempt <= 3 && r.exitCode !== 0 && /long-running import/i.test(r.out); attempt++) {
      log(`chunk ${i + 1}/${files.length} waiting 6s for D1 import slot (retry ${attempt}/3)`);
      Bun.sleepSync(6000);
      r = d1(remote, ['--yes', '--file', f]);
    }
    if (r.exitCode !== 0) { log(`chunk ${i + 1}/${files.length} (${f}) failed: ${r.out.slice(-400)}`); return 1; }
    log(`applied chunk ${i + 1}/${files.length}`);
  }
  return 0;
}

if (import.meta.main) {
  const i = process.argv.indexOf('--data');
  const data = i > 0 ? process.argv[i + 1] : 'data';
  process.exit(exportIndex({
    data,
    apply: process.argv.includes('--apply'),
    local: process.argv.includes('--local'),
  }));
}
