// Identifies and removes low-quality and duplicate cards from D1 while migrating duplicate reviews to survivors.
// Usage:
//   bun pipeline/prune-low-quality.ts [--data data] [--incremental]          # dry run: write data/pruned-ids.json & data/prune-chunks/*.sql
//   bun pipeline/prune-low-quality.ts [--data data] [--incremental] --apply  # apply to remote D1, update meta, verify invariants
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectGrammarTags, GRAMMAR_TAG_IDS } from '../src/shared/grammar';
import { loadCorpusFilter } from './corpus-filter';
import { lit } from './sql';

export type D1Exec = (args: string[]) => { exitCode: number; out: string };
const wrangler: D1Exec = args => {
  const p = Bun.spawnSync(['bunx', 'wrangler', 'd1', 'execute', 'cumle', '--remote', ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, CI: '1' },
  });
  return { exitCode: p.exitCode, out: `${p.stdout.toString()}\n${p.stderr.toString()}` };
};

// PK deletes on sentences only fire sentences_after_delete (card_counts/card_index) once the two non-indexed scan triggers are dropped.
const CHUNK_IDS = 1000;
const STMT_IDS = 200;
const SCAN_CHUNK_IDS = 4500;
const MIGRATE_CHUNK_STMTS = 200;
const PK_TABLES = ['sentences', 'reviews', 'sentence_vocab'] as const;

export const DROP_SCAN_TRIGGERS_SQL = [
  'DROP TRIGGER IF EXISTS sentences_after_delete_tags;',
  'DROP TRIGGER IF EXISTS sentences_after_delete_ux;',
].join('\n') + '\n';

export const CREATE_SCAN_TRIGGERS_SQL = [
  'CREATE TRIGGER IF NOT EXISTS sentences_after_delete_tags AFTER DELETE ON sentences BEGIN',
  '  DELETE FROM sentence_tags WHERE id = OLD.id;',
  'END;',
  'CREATE TRIGGER IF NOT EXISTS sentences_after_delete_ux AFTER DELETE ON sentences BEGIN',
  '  DELETE FROM sentence_vocab WHERE id = OLD.id;',
  '  DELETE FROM episode_lines WHERE id = OLD.id;',
  'END;',
].join('\n') + '\n';

function writeScanPruneFiles(
  outDir: string,
  files: string[],
  ids: number[],
  table: 'sentence_tags' | 'episode_lines',
  suffix: 'tags' | 'lines',
): void {
  for (let i = 0, part = 0; i < ids.length; i += SCAN_CHUNK_IDS, part++) {
    const idList = ids.slice(i, i + SCAN_CHUNK_IDS).join(',');
    const file = join(outDir, `prune-${String(files.length).padStart(3, '0')}-${suffix}-${part}.sql`);
    writeFileSync(file, `DELETE FROM ${table} WHERE id IN (${idList});\n`);
    files.push(file);
  }
}

function readPreviousPrunedIds(data: string): Set<number> {
  const path = join(data, 'pruned-ids.json');
  if (!existsSync(path)) return new Set();
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { ids?: unknown } | unknown[];
    const ids = Array.isArray(raw) ? raw : Array.isArray(raw?.ids) ? raw.ids : [];
    return new Set(ids.filter((x): x is number => typeof x === 'number'));
  } catch {
    return new Set();
  }
}

export function buildPruneSql(opts: { data?: string; incremental?: boolean; log?: (s: string) => void } = {}) {
  const { data = 'data', incremental = false, log = console.log } = opts;
  const previouslyPruned = incremental ? readPreviousPrunedIds(data) : new Set<number>();

  const {
    keptSentences,
    lowQualityReasonCounts,
    duplicateMap,
    prunedIdSet,
  } = loadCorpusFilter(data);

  const reasonCounts: Record<string, number> = { ...lowQualityReasonCounts };
  if (duplicateMap.size > 0) reasonCounts.duplicate = duplicateMap.size;

  const levels: Record<string, number> = {};
  const types: Record<string, number> = {};
  const episodes: Record<number, number> = {};
  const tagCounts: Record<string, number> = Object.fromEntries(GRAMMAR_TAG_IDS.map(id => [id, 0]));
  let keptTotal = 0;

  for (const { sentence: s, res, bd } of keptSentences) {
    if (!res) continue;
    keptTotal++;
    levels[res.level] = (levels[res.level] ?? 0) + 1;
    types[res.type] = (types[res.type] ?? 0) + 1;
    const eps = [...new Set(s.occ.map(o => o[0]))];
    for (const ep of eps) episodes[ep] = (episodes[ep] ?? 0) + 1;
    for (const tag of detectGrammarTags(s.tr, bd)) tagCounts[tag]++;
  }

  const allPrunedIds = [...prunedIdSet].sort((a, b) => a - b);
  writeFileSync(join(data, 'pruned-ids.json'), JSON.stringify({ total: allPrunedIds.length, reasonCounts, ids: allPrunedIds }, null, 2));

  const prunedIds = incremental
    ? allPrunedIds.filter(id => !previouslyPruned.has(id))
    : allPrunedIds;
  const migratePairs = [...duplicateMap.entries()]
    .filter(([dupId]) => !incremental || !previouslyPruned.has(dupId))
    .sort((a, b) => a[0] - b[0]);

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

  const restoreTriggersFile = join(outDir, 'restore-triggers.sql');
  writeFileSync(restoreTriggersFile, CREATE_SCAN_TRIGGERS_SQL);

  const files: string[] = [];
  if (migratePairs.length) {
    for (let i = 0; i < migratePairs.length; i += MIGRATE_CHUNK_STMTS) {
      const chunk = migratePairs.slice(i, i + MIGRATE_CHUNK_STMTS);
      const stmts = chunk.map(([dupId, survivorId]) =>
        `INSERT OR IGNORE INTO reviews (id, due, interval, reps, lapses, last) SELECT ${survivorId}, r.due, r.interval, r.reps, r.lapses, r.last FROM reviews r WHERE r.id = ${dupId} AND EXISTS (SELECT 1 FROM sentences s WHERE s.id = ${survivorId});`,
      );
      const file = join(outDir, `prune-${String(files.length).padStart(3, '0')}-migrate-reviews.sql`);
      writeFileSync(file, stmts.join('\n') + '\n');
      files.push(file);
    }
  }

  if (prunedIds.length) {
    const dropFile = join(outDir, `prune-${String(files.length).padStart(3, '0')}-drop-triggers.sql`);
    writeFileSync(dropFile, DROP_SCAN_TRIGGERS_SQL);
    files.push(dropFile);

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

    writeScanPruneFiles(outDir, files, prunedIds, 'sentence_tags', 'tags');
    writeScanPruneFiles(outDir, files, prunedIds, 'episode_lines', 'lines');
  }

  const metaFile = join(outDir, `prune-${String(files.length).padStart(3, '0')}-meta.sql`);
  const vals = Object.entries(metaUpdates).map(([k, v]) => `(${lit(k)}, ${lit(JSON.stringify(v))})`).join(', ');
  writeFileSync(
    metaFile,
    `${CREATE_SCAN_TRIGGERS_SQL}DELETE FROM card_counts WHERE n <= 0;\nINSERT OR REPLACE INTO meta (key, value) VALUES ${vals};\n`,
  );
  files.push(metaFile);

  log(`flagged ${allPrunedIds.length} cards total (${prunedIds.length} to delete${incremental ? ', incremental' : ''}, ${migratePairs.length} duplicate review migrations, ${keptTotal} kept); wrote ${files.length} SQL chunks`);
  log(`reasons: ${JSON.stringify(reasonCounts)}`);
  return { prunedIds, allPrunedIds, duplicateMap, keptTotal, reasonCounts, files, restoreTriggersFile };
}

export function pruneLowQuality(opts: { data: string; apply: boolean; incremental?: boolean; d1?: D1Exec; log?: (s: string) => void }): number {
  const { data, apply, incremental = false, d1 = wrangler, log = console.log } = opts;
  const { files, keptTotal, restoreTriggersFile } = buildPruneSql({ data, incremental, log });
  if (!apply) return 0;

  let triggersDropped = false;
  let triggersRestored = false;
  try {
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
      if (f.endsWith('-drop-triggers.sql')) triggersDropped = true;
      if (f.endsWith('-meta.sql')) triggersRestored = true;
      log(`applied chunk ${i + 1}/${files.length}`);
    }
  } finally {
    if (triggersDropped && !triggersRestored) {
      const res = d1(['--yes', '--file', restoreTriggersFile]);
      log(res.exitCode === 0
        ? 'restored dropped triggers after chunk failure'
        : `failed to restore dropped triggers: ${res.out.slice(-300)}`);
    }
  }

  const checkSql = [
    'SELECT COUNT(*) AS sentences FROM sentences;',
    'SELECT COALESCE(SUM(n), 0) AS counts_ep0 FROM card_counts WHERE ep = 0;',
    'SELECT COUNT(*) AS idx_ep0 FROM card_index WHERE ep = 0;',
    'SELECT COUNT(*) AS reviews FROM reviews;',
    "SELECT COUNT(*) AS triggers FROM sqlite_master WHERE type = 'trigger' AND name IN ('sentences_after_delete_tags', 'sentences_after_delete_ux');",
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
  const triggersN = res[4]?.results?.[0]?.triggers ?? -1;
  log(`D1 check: sentences=${sentsN}, card_counts(ep=0)=${countsN}, card_index(ep=0)=${idxN}, reviews=${reviewsN}, triggers=${triggersN}, expected_kept=${keptTotal}`);
  if (sentsN !== countsN || idxN + reviewsN !== sentsN || triggersN !== 2) {
    log('D1 invariant mismatch!');
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  const i = process.argv.indexOf('--data');
  const data = i > 0 ? process.argv[i + 1] : 'data';
  process.exit(pruneLowQuality({
    data,
    apply: process.argv.includes('--apply'),
    incremental: process.argv.includes('--incremental'),
  }));
}
