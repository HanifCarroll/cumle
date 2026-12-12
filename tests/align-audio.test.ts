import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEpisodeSpec } from '../pipeline/align-audio';
import {
  applyAlignedOcc,
  buildAlignedSql,
  exportAligned,
  loadAlignedOverrides,
  type D1Exec,
} from '../pipeline/export-aligned';

function createAlignedFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cumle-align-test-'));
  const db = new Database(join(dir, 'llm.sqlite'));
  db.run('CREATE TABLE results (id INTEGER PRIMARY KEY, level TEXT, type TEXT, colloquial TEXT)');
  db.run('CREATE TABLE uploaded (id INTEGER PRIMARY KEY)');
  db.run('CREATE TABLE breakdowns (id INTEGER PRIMARY KEY, words TEXT)');

  db.run(
    "INSERT INTO results VALUES (101, 'B1', 'statement', 'Line one.'), (102, 'A1', 'statement', 'I would.'), (103, 'A1', 'fragment', 'I, uh...')",
  );
  db.run('INSERT INTO uploaded VALUES (101), (102), (103)');
  db.close();

  const lines = [
    JSON.stringify({ id: 101, tr: 'Biz var ya iki aya 150 kilo oluruz.', occ: [[55, 1608475, 1612235]] }),
    JSON.stringify({
      id: 102,
      tr: 'Ben olurum.',
      occ: [[55, 1608475, 1612235], [12, 42000, 44000]],
    }),
    JSON.stringify({ id: 103, tr: 'Ben ya...', occ: [[55, 1620000, 1621000]] }),
  ].join('\n') + '\n';
  writeFileSync(join(dir, 'sentences.jsonl'), lines);

  mkdirSync(join(dir, 'aligned'), { recursive: true });
  writeFileSync(
    join(dir, 'aligned', 'ep055.json'),
    JSON.stringify({
      ep: 55,
      stats: { total: 3, aligned: 2, proportional: 0, srt: 1, avgScore: 0.72, elapsedSec: 12.1 },
      items: [
        { idx: 0, id: 101, tr: 'Biz var ya iki aya 150 kilo oluruz.', cueStartMs: 1608475, cueEndMs: 1612235, startMs: 1608520, endMs: 1611420, score: 0.75, source: 'aligned' },
        { idx: 1, id: 102, tr: 'Ben olurum.', cueStartMs: 1608475, cueEndMs: 1612235, startMs: 1611500, endMs: 1612210, score: 0.71, source: 'aligned' },
        { idx: 2, id: 103, tr: 'Ben ya...', cueStartMs: 1620000, cueEndMs: 1621000, startMs: 1620000, endMs: 1621000, score: 0.0, source: 'srt' },
      ],
    }),
  );
  return dir;
}

describe('forced audio alignment pipeline helpers', () => {
  it('passes pure-Python normalization, windowing, and monotonicity self-tests', () => {
    const r = Bun.spawnSync(['python3', 'pipeline/align-audio.py', '--self-test'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim()).toBe('self-test ok');
  });

  it('parses episode range specs cleanly', () => {
    expect(parseEpisodeSpec('55')).toEqual([55]);
    expect(parseEpisodeSpec('1-3,55')).toEqual([1, 2, 3, 55]);
    expect(parseEpisodeSpec('all').length).toBe(104);
  });

  it('loads aligned overrides, deduplicates collisions, and preserves unaligned episodes', () => {
    const dir = createAlignedFixture();
    try {
      const { overrides, alignedEps } = loadAlignedOverrides(dir);
      expect([...alignedEps]).toEqual([55]);

      const multiEp = applyAlignedOcc(102, [[55, 1608475, 1612235], [12, 42000, 44000]], overrides);
      expect(multiEp.changed).toBe(true);
      expect(multiEp.occ).toEqual([[55, 1611500, 1612210, 71], [12, 42000, 44000]]);

      // Two occurrences mapping to the same (ep, startMs) deduplicate cleanly
      const deduped = applyAlignedOcc(102, [[55, 1608475, 1612235], [55, 1611500, 1612210]], overrides);
      expect(deduped.changed).toBe(true);
      expect(deduped.occ).toEqual([[55, 1611500, 1612210, 71]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('generates targeted sentence UPDATEs and episode_lines SQL while skipping pruned cards', () => {
    const dir = createAlignedFixture();
    try {
      const { files, updatedSentences, targetEps, expectedEpLines } = buildAlignedSql({
        data: dir,
        episodes: [55],
        log: () => {},
      });
      expect(targetEps).toEqual([55]);
      expect(updatedSentences).toBe(2);
      expect(expectedEpLines).toBe(2);
      expect(files.length).toBe(3);

      const sentSql = readFileSync(files[0], 'utf8');
      expect(sentSql).toContain("UPDATE sentences SET occ = '[[55,1608520,1611420,75]]' WHERE id = 101;");
      expect(sentSql).toContain("UPDATE sentences SET occ = '[[55,1611500,1612210,71],[12,42000,44000]]' WHERE id = 102;");
      expect(sentSql).not.toContain('id = 103');

      const clearSql = readFileSync(files[1], 'utf8');
      expect(clearSql).toBe('DELETE FROM episode_lines WHERE ep IN (55);\n');

      const linesSql = readFileSync(files[2], 'utf8');
      expect(linesSql).toContain('(55,1608520,1611420,101)');
      expect(linesSql).toContain('(55,1611500,1612210,102)');
      expect(linesSql).not.toContain('103');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verifies D1 counts after applying aligned chunks', () => {
    const dir = createAlignedFixture();
    try {
      const calls: string[][] = [];
      const mockD1: D1Exec = args => {
        calls.push(args);
        if (args[0] === '--json') {
          return {
            exitCode: 0,
            out: JSON.stringify([
              { results: [{ sentences: 2 }] },
              { results: [{ counts_ep0: 2 }] },
              { results: [{ ep_lines: 2 }] },
            ]),
          };
        }
        return { exitCode: 0, out: '' };
      };
      const code = exportAligned({ data: dir, episodes: [55], apply: true, d1: mockD1, log: () => {} });
      expect(code).toBe(0);
      expect(calls.length).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
