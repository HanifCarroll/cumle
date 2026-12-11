// Applies forced-aligned timestamps from data/aligned/epNNN.json into remote/local D1 sentences.occ and episode_lines.
// Usage:
//   bun pipeline/export-aligned.ts --episodes 55 [--data data] [--apply | --local] [--resume-from N]
//   bun pipeline/export-aligned.ts --episodes all [--data data] [--apply | --local] [--resume-from N]
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLowQualityCard } from '../src/card-quality';
import type { BreakdownEntry } from '../src/grammar';
import { parseEpisodeSpec } from './align-audio';
import { lit } from './sql';

export type OccTuple = [number, number, number];
export type AlignedOverlay = Map<string, [number, number]>;
export type D1Exec = (args: string[]) => { exitCode: number; out: string };

type RawSentence = {
  id: number;
  tr: string;
  occ: OccTuple[];
};

type AlignedFile = {
  ep: number;
  items: Array<{
    idx: number;
    id: number;
    cueStartMs: number;
    cueEndMs: number;
    startMs: number;
    endMs: number;
  }>;
};

const SENT_STMT_CHUNK = 1000;
const LINE_FILE_ROWS = 12_000;
const LINE_STMT_ROWS = 250;

function makeD1(remote: boolean): D1Exec {
  const target = remote ? '--remote' : '--local';
  return args => {
    const p = Bun.spawnSync(['bunx', 'wrangler', 'd1', 'execute', 'cumle', target, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, CI: '1' },
    });
    return { exitCode: p.exitCode, out: `${p.stdout.toString()}\n${p.stderr.toString()}` };
  };
}

export function loadAlignedOverrides(data: string): { overrides: AlignedOverlay; alignedEps: Set<number> } {
  const overrides: AlignedOverlay = new Map();
  const alignedEps = new Set<number>();
  const dir = join(data, 'aligned');
  if (!existsSync(dir)) return { overrides, alignedEps };

  for (const file of readdirSync(dir).filter(f => /^ep\d{3}\.json$/.test(f)).sort()) {
    const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as AlignedFile;
    const ep = Number(parsed.ep);
    if (!Number.isInteger(ep)) continue;
    alignedEps.add(ep);
    for (const item of parsed.items ?? []) {
      const key = `${ep}:${item.cueStartMs}:${item.id}`;
      if (!overrides.has(key)) {
        overrides.set(key, [item.startMs, item.endMs]);
      }
    }
  }
  return { overrides, alignedEps };
}

export function applyAlignedOcc(
  id: number,
  occ: OccTuple[],
  overrides: AlignedOverlay,
): { occ: OccTuple[]; changed: boolean } {
  if (!overrides.size) return { occ, changed: false };
  const next: OccTuple[] = [];
  const seen = new Set<string>();
  let changed = false;

  for (const [ep, origStart, origEnd] of occ) {
    const hit = overrides.get(`${ep}:${origStart}:${id}`);
    const startMs = hit ? hit[0] : origStart;
    const endMs = hit ? hit[1] : origEnd;
    if (hit && (startMs !== origStart || endMs !== origEnd)) {
      changed = true;
    }
    const dedupeKey = `${ep}:${startMs}`;
    if (seen.has(dedupeKey)) {
      changed = true;
      continue;
    }
    seen.add(dedupeKey);
    next.push([ep, startMs, endMs]);
  }
  return { occ: next, changed };
}

export function buildAlignedSql(opts: {
  data?: string;
  episodes?: number[] | 'all';
  log?: (s: string) => void;
} = {}) {
  const { data = 'data', episodes = 'all', log = console.log } = opts;
  const { overrides, alignedEps } = loadAlignedOverrides(data);
  const targetEps = (
    episodes === 'all'
      ? [...alignedEps]
      : [...new Set(episodes)].filter(e => alignedEps.has(e))
  ).sort((a, b) => a - b);

  const outDir = join(data, 'align-chunks');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  if (!targetEps.length) {
    log('no aligned episode files found for target episodes');
    return { files: [] as string[], updatedSentences: 0, targetEps, expectedEpLines: 0 };
  }

  const targetEpSet = new Set(targetEps);
  const db = new Database(join(data, 'llm.sqlite'));
  const uploadedIds = new Set((db.query('SELECT id FROM uploaded').all() as { id: number }[]).map(r => r.id));
  const resMeta = new Map(
    (db.query('SELECT id, type, colloquial FROM results').all() as { id: number; type: string; colloquial: string }[])
      .map(r => [r.id, r]),
  );
  const breakdowns = new Map(
    (db.query('SELECT id, words FROM breakdowns').all() as { id: number; words: string }[])
      .map(r => [r.id, r.words]),
  );

  const allSentences: RawSentence[] = readFileSync(join(data, 'sentences.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l));

  const sentStmts: string[] = [];
  const epLineSet = new Set<string>();
  const epLineVals: string[] = [];
  let keptCount = 0;

  for (const s of allSentences) {
    if (!uploadedIds.has(s.id)) continue;
    let bd: BreakdownEntry[] | null = null;
    const rawBd = breakdowns.get(s.id);
    if (rawBd) {
      try { bd = JSON.parse(rawBd) as BreakdownEntry[]; } catch { bd = null; }
    }
    const rm = resMeta.get(s.id);
    if (rm && isLowQualityCard(s.tr, rm.type, rm.colloquial, bd)) continue;
    keptCount++;

    const { occ: newOcc, changed } = applyAlignedOcc(s.id, s.occ, overrides);
    const touchesTarget = s.occ.some(o => targetEpSet.has(o[0])) || newOcc.some(o => targetEpSet.has(o[0]));
    if (touchesTarget && changed) {
      sentStmts.push(`UPDATE sentences SET occ = ${lit(JSON.stringify(newOcc))} WHERE id = ${s.id};`);
    }

    for (const [ep, startMs, endMs] of newOcc) {
      if (!targetEpSet.has(ep)) continue;
      const k = `${ep}:${startMs}:${s.id}`;
      if (epLineSet.has(k)) continue;
      epLineSet.add(k);
      epLineVals.push(`(${ep},${startMs},${endMs},${s.id})`);
    }
  }

  const files: string[] = [];
  for (let i = 0; i < sentStmts.length; i += SENT_STMT_CHUNK) {
    const file = join(outDir, `align-sent-${String(files.length).padStart(3, '0')}.sql`);
    writeFileSync(file, sentStmts.slice(i, i + SENT_STMT_CHUNK).join('\n') + '\n');
    files.push(file);
  }

  const isFullDelete = episodes === 'all' && targetEps.length === 104;
  const delSql = isFullDelete
    ? 'DELETE FROM episode_lines;\n'
    : `DELETE FROM episode_lines WHERE ep IN (${targetEps.join(',')});\n`;
  const delFile = join(outDir, `align-lines-${String(files.length).padStart(3, '0')}-clear.sql`);
  writeFileSync(delFile, delSql);
  files.push(delFile);

  for (let i = 0; i < epLineVals.length; i += LINE_FILE_ROWS) {
    const chunk = epLineVals.slice(i, i + LINE_FILE_ROWS);
    const stmts: string[] = [];
    for (let j = 0; j < chunk.length; j += LINE_STMT_ROWS) {
      stmts.push(`INSERT OR IGNORE INTO episode_lines (ep, start_ms, end_ms, id) VALUES\n${chunk.slice(j, j + LINE_STMT_ROWS).join(',\n')};`);
    }
    const file = join(outDir, `align-lines-${String(files.length).padStart(3, '0')}.sql`);
    writeFileSync(file, stmts.join('\n') + '\n');
    files.push(file);
  }

  log(
    `prepared ${files.length} SQL chunk(s) for ${targetEps.length} episode(s): ` +
    `${sentStmts.length} sentence updates, ${epLineVals.length} episode_lines (kept corpus=${keptCount})`,
  );
  return { files, updatedSentences: sentStmts.length, targetEps, expectedEpLines: epLineVals.length, keptCount };
}

export function exportAligned(opts: {
  data?: string;
  episodes?: number[] | 'all';
  apply?: boolean;
  local?: boolean;
  resumeFrom?: number;
  d1?: D1Exec;
  log?: (s: string) => void;
} = {}): number {
  const {
    data = 'data',
    episodes = 'all',
    apply = false,
    local = false,
    resumeFrom = 0,
    log = console.log,
  } = opts;
  const remote = apply && !local;
  const shouldExec = apply || local;
  const d1 = opts.d1 ?? makeD1(remote);

  const { files, targetEps, expectedEpLines, keptCount } = buildAlignedSql({ data, episodes, log });
  if (!shouldExec || !files.length) return 0;

  const startIdx = Math.max(0, resumeFrom);
  for (let i = startIdx; i < files.length; i++) {
    const f = files[i];
    if (i > startIdx && remote) Bun.sleepSync(800);
    let r = d1(['--yes', '--file', f]);
    for (let attempt = 1; attempt <= 3 && r.exitCode !== 0 && /long-running import|SQLITE_BUSY/i.test(r.out); attempt++) {
      log(`chunk ${i + 1}/${files.length} busy (retry ${attempt}/3)`);
      Bun.sleepSync(4000);
      r = d1(['--yes', '--file', f]);
    }
    if (r.exitCode !== 0) {
      log(`chunk ${i + 1}/${files.length} (${f}) failed (resume with --resume-from ${i}): ${r.out.slice(-400)}`);
      return 1;
    }
    log(`applied chunk ${i + 1}/${files.length}`);
  }

  const checkSql = [
    'SELECT COUNT(*) AS sentences FROM sentences;',
    'SELECT COALESCE(SUM(n), 0) AS counts_ep0 FROM card_counts WHERE ep = 0;',
    `SELECT COUNT(*) AS ep_lines FROM episode_lines WHERE ep IN (${targetEps.join(',')});`,
  ].join(' ');
  const chk = d1(['--json', '--command', checkSql]);
  if (chk.exitCode !== 0) {
    log(`invariant query failed: ${chk.out.slice(-300)}`);
    return 1;
  }
  const res = JSON.parse(chk.out.slice(chk.out.indexOf('['))) as Array<{ results: Record<string, number>[] }>;
  const sentsN = res[0]?.results?.[0]?.sentences ?? -1;
  const countsN = res[1]?.results?.[0]?.counts_ep0 ?? -1;
  const epLinesN = res[2]?.results?.[0]?.ep_lines ?? -1;
  log(`D1 check: sentences=${sentsN} (expected=${keptCount}), card_counts(ep=0)=${countsN}, ep_lines(target)=${epLinesN} (expected=${expectedEpLines})`);
  if (sentsN !== countsN || epLinesN !== expectedEpLines) {
    log('D1 invariant mismatch!');
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const data = arg('--data') ?? 'data';
  const epRaw = arg('--episodes') ?? 'all';
  const episodes: number[] | 'all' = epRaw === 'all' ? 'all' : parseEpisodeSpec(epRaw);
  const resumeRaw = arg('--resume-from');
  const resumeFrom = resumeRaw !== undefined ? Number(resumeRaw) : 0;
  process.exit(exportAligned({
    data,
    episodes,
    apply: process.argv.includes('--apply'),
    local: process.argv.includes('--local'),
    resumeFrom: Number.isFinite(resumeFrom) ? resumeFrom : 0,
  }));
}
