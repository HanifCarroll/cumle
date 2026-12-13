import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPruneSql, pruneLowQuality, type D1Exec } from '../pipeline/prune-low-quality';
import { isLowQualityCard, lowQualityReason } from '../src/shared/card-quality';

describe('lowQualityReason / isLowQualityCard', () => {
  it('flags the screenshot noise cards and all low-quality patterns', () => {
    // All 3 screenshot cards
    expect(lowQualityReason('Ben ya...', 'fragment', 'I, uh...')).toBe('trailing_ellipsis');
    expect(lowQualityReason('Ya, ya.', 'interjection', 'Yeah, yeah.')).toBe('repeated_single_word');
    expect(lowQualityReason('Bir, bir.', 'fragment', 'One–one.')).toBe('repeated_single_word');

    // Other junk patterns
    expect(lowQualityReason('Benim.', 'fragment', 'Me.', [{ w: 'Benim', base: 'ben', meaning: 'me' }])).toBe('bare_1w_pronoun');
    expect(lowQualityReason('Bende bende!', 'exclamation', "I've got it!")).toBe('repeated_single_word');
    expect(lowQualityReason('Be-be...', 'fragment', 'I-I...')).toBe('trailing_ellipsis');
    expect(lowQualityReason('Be-be.', 'fragment', 'I-I.')).toBe('stutter_hyphen');
    expect(lowQualityReason('İskender.', 'interjection', 'İskender.')).toBe('filler_or_name_only');
    expect(lowQualityReason('Oh, oh, oh tamam.', 'interjection', 'Oh, good, okay.')).toBe('filler_or_name_only');
    expect(lowQualityReason('Abi ben seni dinliyordum da--', 'fragment', 'Bro I was listening to you--')).toBe('interrupted_dash');
    expect(lowQualityReason('Bir, iki, üç!', 'fragment', 'One, two, three!')).toBe('numbers_only');
    expect(lowQualityReason('Nedir ya, nedir ya?', 'question', 'What is it?')).toBe('repeated_single_word');
    expect(lowQualityReason('Ne mı ya?', 'question', 'What do you mean what?')).toBe('pronoun_filler_only');
    expect(lowQualityReason('Ben ya, ben!', 'exclamation', "It's me!")).toBe('pronoun_filler_only');
    expect(lowQualityReason('Hadi ya.', 'interjection', 'Come on.')).toBe('filler_or_name_only');
    expect(lowQualityReason('Ha, dışarı.', 'fragment', 'Oh, outside.')).toBe('filler_heavy_frag_interj');
    expect(isLowQualityCard('Tatlı.', 'fragment', 'Dessert.')).toBe(true);
  });

  it('preserves real, useful short Turkish sentences and greetings', () => {
    const keep: [string, string, string][] = [
      ['Olmaz olmaz, bunu yapmaz, yapamaz.', 'statement', "No, no. He won't do this. He can't."],
      ['Üç ay.', 'fragment', 'Three months.'],
      ['Bu kravat.', 'statement', 'This is a tie.'],
      ['Çay mı?', 'question', 'Tea?'],
      ['Ne oluyor bana?', 'question', "What's happening to me?"],
      ['Bana mı?', 'question', 'Me?'],
      ['Benimle misiniz?', 'question', 'Are you with me?'],
      ['Hoş bulduk.', 'statement', 'Thank you for having us.'],
      ['Merhaba.', 'interjection', 'Hello.'],
      ['Aldım.', 'statement', 'I already bought some.'],
      ['Ben sana, sen bana.', 'fragment', 'I help you, you help me.'],
    ];
    for (const [tr, type, en] of keep) {
      expect(lowQualityReason(tr, type, en)).toBeNull();
    }
  });
});

function createFixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cumle-prune-test-'));
  const db = new Database(join(dir, 'llm.sqlite'));
  db.run('CREATE TABLE results (id INTEGER PRIMARY KEY, level TEXT, type TEXT, colloquial TEXT)');
  db.run('CREATE TABLE uploaded (id INTEGER PRIMARY KEY)');
  db.run('CREATE TABLE breakdowns (id INTEGER PRIMARY KEY, words TEXT)');

  db.run("INSERT INTO results VALUES (1, 'A1', 'fragment', 'I, uh...'), (2, 'A1', 'statement', 'Hello, how are you?')");
  db.run('INSERT INTO uploaded VALUES (1), (2)');
  db.close();

  const lines = [
    JSON.stringify({ id: 1, tr: 'Ben ya...', words: 2, occ: [[1, 1000, 2000]] }),
    JSON.stringify({ id: 2, tr: 'Merhaba, nasılsın?', words: 2, occ: [[1, 3000, 5000]] }),
  ].join('\n') + '\n';
  writeFileSync(join(dir, 'sentences.jsonl'), lines);
  return dir;
}

describe('pruneLowQuality SQL generation & trigger safety', () => {
  it('drops non-indexed scan triggers first, uses direct IN deletes, and recreates triggers in meta', () => {
    const dir = createFixtureDir();
    try {
      const { prunedIds, keptTotal, files, restoreTriggersFile } = buildPruneSql({ data: dir, log: () => {} });
      expect(prunedIds).toEqual([1]);
      expect(keptTotal).toBe(1);
      expect(files.length).toBe(5);
      expect(files[0].endsWith('prune-000-drop-triggers.sql')).toBe(true);
      expect(files[4].endsWith('-meta.sql')).toBe(true);

      const dropSql = readFileSync(files[0], 'utf8');
      expect(dropSql).toContain('DROP TRIGGER IF EXISTS sentences_after_delete_tags;');
      expect(dropSql).toContain('DROP TRIGGER IF EXISTS sentences_after_delete_ux;');

      const pkSql = readFileSync(files[1], 'utf8');
      const sPos = pkSql.indexOf('DELETE FROM sentences WHERE id IN (1);');
      const rPos = pkSql.indexOf('DELETE FROM reviews WHERE id IN (1);');
      const vPos = pkSql.indexOf('DELETE FROM sentence_vocab WHERE id IN (1);');
      expect(sPos).toBeGreaterThanOrEqual(0);
      expect(rPos).toBeGreaterThan(sPos);
      expect(vPos).toBeGreaterThan(rPos);

      const tagsSql = readFileSync(files[2], 'utf8');
      expect(tagsSql).toBe('DELETE FROM sentence_tags WHERE id IN (1);\n');
      expect(tagsSql).not.toContain('TEMP TABLE');

      const linesSql = readFileSync(files[3], 'utf8');
      expect(linesSql).toBe('DELETE FROM episode_lines WHERE id IN (1);\n');
      expect(linesSql).not.toContain('TEMP TABLE');

      const metaSql = readFileSync(files[4], 'utf8');
      expect(metaSql).toContain('CREATE TRIGGER IF NOT EXISTS sentences_after_delete_tags AFTER DELETE ON sentences BEGIN');
      expect(metaSql).toContain('CREATE TRIGGER IF NOT EXISTS sentences_after_delete_ux AFTER DELETE ON sentences BEGIN');
      expect(readFileSync(restoreTriggersFile, 'utf8')).toContain('CREATE TRIGGER IF NOT EXISTS sentences_after_delete_tags');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restores dropped triggers via restore-triggers.sql if a middle chunk fails', () => {
    const dir = createFixtureDir();
    try {
      const calls: string[][] = [];
      const mockD1: D1Exec = args => {
        calls.push(args);
        if (args[2]?.endsWith('prune-001.sql')) {
          return { exitCode: 1, out: 'simulated D1 error' };
        }
        return { exitCode: 0, out: '' };
      };

      const code = pruneLowQuality({ data: dir, apply: true, d1: mockD1, log: () => {} });
      expect(code).toBe(1);
      expect(calls.length).toBe(3);
      expect(calls[0][2]?.endsWith('prune-000-drop-triggers.sql')).toBe(true);
      expect(calls[1][2]?.endsWith('prune-001.sql')).toBe(true);
      expect(calls[2][2]?.endsWith('restore-triggers.sql')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
