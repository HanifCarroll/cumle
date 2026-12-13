import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { Miniflare } from 'miniflare';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPruneSql, pruneLowQuality, type D1Exec } from '../pipeline/prune-low-quality';
import { canonicalDedupeKey, findDuplicatePruneMap } from '../src/shared/dedupe';

describe('canonicalDedupeKey and findDuplicatePruneMap', () => {
  it('folds punctuation, smart apostrophes, non-contrastive circumflexes, and word order', () => {
    expect(canonicalDedupeKey('Eve gidiyorum.')).toBe(canonicalDedupeKey('Gidiyorum eve!'));
    expect(canonicalDedupeKey("Çay'ı ver.")).toBe(canonicalDedupeKey('Çay’ı ver!'));
    expect(canonicalDedupeKey('Helal olsun.')).toBe(canonicalDedupeKey('Helâl olsun.'));
    expect(canonicalDedupeKey('Elma da al.')).toBe(canonicalDedupeKey('Al elma da.'));
  });

  it('preserves enclitic attachments and circumflex minimal pairs', () => {
    // Question enclitic attached to different words stays distinct
    expect(canonicalDedupeKey('Kalem mi kırıldı?')).not.toBe(canonicalDedupeKey('Kalem kırıldı mı?'));
    // Minimal pair circumflexes stay distinct
    expect(canonicalDedupeKey('Hâlâ burada.')).not.toBe(canonicalDedupeKey('Hala burada.'));
    expect(canonicalDedupeKey('Kâr etti.')).not.toBe(canonicalDedupeKey('Kar etti.'));
  });

  it('picks survivor by verified audio > nOcc > bestAudioScore > id', () => {
    const pruneMap = findDuplicatePruneMap([
      { id: 10, tr: 'Gidiyorum eve.', nOcc: 5, hasVerifiedAudio: false, bestAudioScore: 0 },
      { id: 20, tr: 'Eve gidiyorum.', nOcc: 2, hasVerifiedAudio: true, bestAudioScore: 0.91 },
      { id: 30, tr: 'Eve gidiyorum!', nOcc: 4, hasVerifiedAudio: true, bestAudioScore: 0.55 },
    ]);
    // id 30 has verified audio and higher nOcc (4 > 2) than id 20; id 10 has unverified audio
    expect(pruneMap.get(10)).toBe(30);
    expect(pruneMap.get(20)).toBe(30);
    expect(pruneMap.has(30)).toBe(false);
  });
});

describe('duplicate pruning and Miniflare review migration', () => {
  it('migrates duplicate reviews to survivor before deleting duplicate rows and supports incremental prune', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cumle-dedupe-test-'));
    const mf = new Miniflare({
      modules: true,
      script: 'export default {fetch(){return new Response("")}}',
      compatibilityDate: '2026-07-30',
      d1Databases: ['DB'],
    });
    try {
      const db = (await mf.getD1Database('DB')) as unknown as D1Database;
      for (const f of readdirSync('migrations').sort()) {
        await db.exec(readFileSync(`migrations/${f}`, 'utf8').replace(/--.*$/gm, '').replace(/\s*\n\s*/g, ' '));
      }

      // Seed 3 cards: id 101 (already low-quality in previous prune), id 201 (dup of 202 with review), id 202 (survivor unreviewed)
      await db.batch([
        db.prepare("INSERT INTO sentences VALUES (201, 'Gidiyorum eve.', 'going home', 'I am going home.', 'A1', 'statement', 2, 1, '[5]', '[[5,1000,2000]]', NULL)"),
        db.prepare("INSERT INTO sentences VALUES (202, 'Eve gidiyorum.', 'home going', 'I am going home.', 'A1', 'statement', 2, 3, '[2,8,9]', '[[2,1000,2000],[8,3000,4000],[9,5000,6000]]', NULL)"),
        db.prepare("INSERT INTO reviews VALUES (201, 9999999999999, 1, 1, 0, 123456)"),
        db.prepare("INSERT INTO sentence_tags VALUES ('to-e', 201, 'A1', 'statement', 0, 5), ('to-e', 202, 'A1', 'statement', 0, 2)"),
        db.prepare("INSERT INTO episode_lines VALUES (5, 1000, 2000, 201), (2, 1000, 2000, 202)"),
      ]);

      const sqlite = new Database(join(dir, 'llm.sqlite'));
      sqlite.run('CREATE TABLE results (id INTEGER PRIMARY KEY, level TEXT, type TEXT, colloquial TEXT)');
      sqlite.run('CREATE TABLE uploaded (id INTEGER PRIMARY KEY)');
      sqlite.run('CREATE TABLE breakdowns (id INTEGER PRIMARY KEY, words TEXT)');
      sqlite.run("INSERT INTO results VALUES (101, 'A1', 'fragment', 'Uh...'), (201, 'A1', 'statement', 'I am going home.'), (202, 'A1', 'statement', 'I am going home.')");
      sqlite.run('INSERT INTO uploaded VALUES (101), (201), (202)');
      sqlite.close();

      writeFileSync(join(dir, 'sentences.jsonl'), [
        JSON.stringify({ id: 101, tr: 'Ben ya...', words: 2, occ: [[1, 100, 200]] }),
        JSON.stringify({ id: 201, tr: 'Gidiyorum eve.', words: 2, occ: [[5, 1000, 2000]] }),
        JSON.stringify({ id: 202, tr: 'Eve gidiyorum.', words: 2, occ: [[2, 1000, 2000], [8, 3000, 4000], [9, 5000, 6000]] }),
      ].join('\n') + '\n');
      mkdirSync(join(dir, 'aligned'), { recursive: true });
      writeFileSync(join(dir, 'aligned', 'ep002.json'), JSON.stringify({
        ep: 2,
        items: [{ id: 202, source: 'aligned', score: 0.9 }],
      }));
      // Pretend id 101 was already pruned earlier
      writeFileSync(join(dir, 'pruned-ids.json'), JSON.stringify({ total: 1, ids: [101] }));

      const built = buildPruneSql({ data: dir, incremental: true, log: () => {} });
      expect(built.prunedIds).toEqual([201]);
      expect(built.allPrunedIds).toEqual([101, 201]);
      expect(built.keptTotal).toBe(1);

      const d1Exec: D1Exec = args => {
        if (args[0] === '--json') {
          return { exitCode: 0, out: JSON.stringify([{ results: [{ sentences: 1 }] }, { results: [{ counts_ep0: 1 }] }, { results: [{ idx_ep0: 0 }] }, { results: [{ reviews: 1 }] }, { results: [{ triggers: 2 }] }]) };
        }
        return { exitCode: 0, out: '' };
      };
      // Execute the generated SQL directly against Miniflare D1 to verify invariants
      for (const f of built.files) {
        const sql = readFileSync(f, 'utf8').replace(/\s*\n\s*/g, ' ');
        await db.exec(sql);
      }

      const sents = await db.prepare('SELECT id FROM sentences').all<any>();
      expect(sents.results).toEqual([{ id: 202 }]);
      const revs = await db.prepare('SELECT id, reps, last FROM reviews').all<any>();
      expect(revs.results).toEqual([{ id: 202, reps: 1, last: 123456 }]);
      const idx = await db.prepare('SELECT COUNT(*) AS n FROM card_index WHERE ep = 0').first<any>();
      expect(idx).toEqual({ n: 0 }); // migrated review removed 202 from card_index via reviews_after_insert
      const counts = await db.prepare('SELECT COALESCE(SUM(n), 0) AS n FROM card_counts WHERE ep = 0').first<any>();
      expect(counts).toEqual({ n: 1 });
      const tags = await db.prepare('SELECT id FROM sentence_tags').all<any>();
      expect(tags.results).toEqual([{ id: 202 }]);
      const lines = await db.prepare('SELECT id FROM episode_lines').all<any>();
      expect(lines.results).toEqual([{ id: 202 }]);

      expect(pruneLowQuality({ data: dir, apply: true, incremental: true, d1: d1Exec, log: () => {} })).toBe(0);
    } finally {
      await mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
