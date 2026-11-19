import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Miniflare } from 'miniflare';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportBreakdown } from '../pipeline/export-breakdown';
import type { Sentence } from '../pipeline/plan';
import { changedBreakdowns, hasBreakdownColumn, hashOf, upsertSentences } from '../pipeline/sql';
import { buildBreakdownPrompt, checkWords, planBreakdown, tokens, validateBreakdown, type BdItem } from '../pipeline/words';

// Synthetic sentences only.
const card = (w: string) => ({ w, base: w.toLocaleLowerCase('tr'), meaning: 'm', parts: '' });

describe('tokens', () => {
  it('lowercases the Turkish way and keeps apostrophes inside words', () => {
    expect(tokens("İyi mi, Leyla'nın ISLAK kedisi?")).toEqual(['iyi', 'mi', 'leylanın', 'ıslak', 'kedisi']);
    expect(tokens('Ali’nin evi')).toEqual(['alinin', 'evi']);
  });
  it('drops punctuation-only tokens such as ... and a lone dash', () => {
    expect(tokens('- Değil mi ... yani -- "tamam"...')).toEqual(['değil', 'mi', 'yani', 'tamam']);
    expect(tokens('...')).toEqual([]);
  });
});

describe('checkWords', () => {
  it("accepts entries aligned with the sentence's tokens, written as they appear", () => {
    const got = checkWords("Leyla'nın kedisi değil mi?", [card("Leyla'nın"), card('kedisi'), card('değil'), card('mi?')]);
    expect(got?.map(x => x.w)).toEqual(["Leyla'nın", 'kedisi', 'değil', 'mi']);
  });
  it('accepts a different case or a missing or curly apostrophe in w, and stores w as written in tr', () => {
    expect(checkWords("Leyla'nın evi.", [card('LEYLA’NIN'), card('evi')])?.[0].w).toBe("Leyla'nın");
    expect(checkWords("N'aber ya?", [card('Naber'), card('ya')])?.map(x => x.w)).toEqual(["N'aber", 'ya']);
  });
  it('rejects a missing, extra, merged, or reordered word', () => {
    const tr = 'Değil mi... evet!';
    expect(checkWords(tr, [card('değil'), card('evet')])).toBeNull();
    expect(checkWords(tr, [card('değil mi'), card('evet')])).toBeNull();
    expect(checkWords(tr, [card('mi'), card('değil'), card('evet')])).toBeNull();
    expect(checkWords(tr, [card('değil'), card('mi'), card('...'), card('evet')])).toBeNull();
  });
  it('ignores hyphens and double quotes inside a word, and keeps w as written', () => {
    expect(checkWords('Ya dede, bu-bu zehirli.', [card('ya'), card('dede'), card('bubu'), card('zehirli')])?.[2].w).toBe('bu-bu');
    expect(checkWords('O lafın aslı "sessiz sedasız"dır.', [card('o'), card('lafın'), card('aslı'), card('sessiz'), card('sedasızdır')])?.[4].w).toBe('sedasız"dır');
    expect(checkWords('Ca-Can gel.', [card('Ca-Can'), card('gel')])?.[0].w).toBe('Ca-Can');
    expect(checkWords('Ya "Ne dedim?"i var.', [card('ya'), card('ne'), card('dedimi'), card('var')])?.[2].w).toBe('dedim?"i');
    expect(checkWords('Tek başımaydım.', [card('tek'), card('başıma\u00adydım')])?.[1].w).toBe('başımaydım');
    expect(checkWords('Abi sakıza.', [card('abi'), card('sakız\u200b\u200ba')])?.[1].w).toBe('sakıza');
    expect(checkWords("Paranın 49,7'sini aldı.", [card('paranın'), card("49,7'sini"), card('aldı')])?.[1].w).toBe("49,7'sini");
    expect(checkWords("Paranın 49,7'sini aldı.", [card('paranın'), card("497'sini"), card('aldı')])).toBeNull();
    expect(checkWords('6+2 eder.', [card('62'), card('eder')])).toBeNull();
    expect(checkWords('6+2 eder.', [card('6+2'), card('eder')])?.[0].w).toBe('6+2');
    for (const n of ['2.5', '1/2', '9:30']) expect(checkWords(`${n} oldu.`, [card(n.replace(/\D/g, '')), card('oldu')])).toBeNull();
    expect(checkWords('bu-bu gel.', [card('bu'), card('bu'), card('gel')])).toBeNull();
  });
  it('rejects an empty base or meaning but allows empty parts, with no length caps', () => {
    expect(checkWords('Evet.', [{ w: 'Evet', base: '', meaning: 'yes', parts: '' }])).toBeNull();
    expect(checkWords('Evet.', [{ w: 'Evet', base: 'evet', meaning: ' ', parts: '' }])).toBeNull();
    const long = 'yes '.repeat(200).trim();
    expect(checkWords('Evet.', [{ w: 'Evet', base: 'evet', meaning: long }])).toEqual([{ w: 'Evet', base: 'evet', meaning: long, parts: '' }]);
  });
});

describe('validateBreakdown', () => {
  const items: BdItem[] = Array.from({ length: 10 }, (_, i) => ({ n: i + 1, id: 100 + i, tr: `Kelime ${i}.`, literal: 'l', colloquial: 'c' }));
  const row = (i: number) => JSON.stringify({ n: i + 1, words: [card('Kelime'), card(String(i))] });
  it('repairs a row whose opening {" the model dropped', () => {
    const text = `[\n${items.map((_, i) => (i === 4 ? row(i).slice(2) : row(i))).join(',\n')}\n]`;
    expect(text).toContain('\nn":5,');
    expect(validateBreakdown(text, items).rows.map(r => r.id)).toEqual(items.map(x => x.id));
  });
  it('drops a few bad rows but rejects the batch when more than 10% fail', () => {
    const bad = (i: number) => JSON.stringify({ n: i + 1, words: [card('Kelime')] });
    const few = `[${items.map((_, i) => (i < 3 ? bad(i) : row(i))).join(',')}]`;
    expect(validateBreakdown(few, items)).toMatchObject({ rows: items.slice(3).map(x => ({ id: x.id })), failed: [100, 101, 102] });
    const many = `[${items.map((_, i) => (i < 4 ? bad(i) : row(i))).join(',')}]`;
    const v = validateBreakdown(many, items);
    expect(v.rows).toEqual([]);
    expect(v.failed).toEqual([100, 101, 102, 103]); // only the sentences that failed, not their valid neighbours
    expect(v.error).toContain('4 of 10');
    expect(validateBreakdown('no json', items)).toMatchObject({ rows: [], failed: [], undecodable: true }); // no sentence is blamed
  });
  it('sends the fixed prompt followed by the items', () => {
    const p = buildBreakdownPrompt(items.slice(0, 1));
    expect(p).toStartWith('You write word cards for an A1 English-speaking learner of Turkish');
    expect(p).toEndWith('Input:\n[{"n":1,"tr":"Kelime 0.","literal":"l","colloquial":"c"}]');
  });
});

describe('planBreakdown', () => {
  const s = (id: number, ep: number, at: number, n: number): Sentence => ({ id, tr: Array(n).fill('söz').join(' ') + '.', occ: [[ep, at, at + 1000]] });
  const all = [s(1, 2, 0, 3), s(2, 1, 500, 4), s(3, 1, 100, 2), s(4, 1, 900, 5), s(5, 3, 0, 1), s(6, 1, 0, 2)];
  const res = (level: string) => ({ level, literal: 'l', colloquial: 'c' });
  const results = new Map([[1, res('A1')], [2, res('A1')], [3, res('B1')], [4, res('A1')], [5, res('A2')]]); // 6 untranslated
  it('orders A1 first, then A2 and up, each level in episode and subtitle order, splitting at the word budget', () => {
    const b = planBreakdown(all, results, new Set(), { maxWords: 9, maxItems: 120 });
    expect(b.map(x => x.items.map(i => i.id))).toEqual([[2, 4], [1], [5], [3]]);
    expect(b[0].items.map(i => i.n)).toEqual([1, 2]);
    expect(b[0].name).toBe('bd-A1-0001-2');
  });
  it('caps sentences per batch and skips done sentences', () => {
    const b = planBreakdown(all, results, new Set([4]), { maxWords: 500, maxItems: 1 });
    expect(b.map(x => x.items.map(i => i.id))).toEqual([[2], [1], [5], [3]]);
  });
});

describe('export SQL against D1', () => {
  let mf: Miniflare, db: D1Database;
  beforeAll(async () => {
    mf = new Miniflare({ modules: true, script: 'export default {fetch(){return new Response("")}}', compatibilityDate: '2026-07-30', d1Databases: ['DB'] });
    db = (await mf.getD1Database('DB')) as unknown as D1Database;
    for (const q of readFileSync('migrations/0001_initial.sql', 'utf8').replace(/--.*$/gm, '').split(';').map(x => x.trim()).filter(Boolean)) await db.prepare(q).run();
    await db.prepare('ALTER TABLE sentences ADD COLUMN breakdown TEXT').run(); // as the redesign branch's migration does
  });
  afterAll(() => mf.dispose());

  it("re-uploading a translation keeps the row's breakdown", async () => {
    const v = (lit: string) => [7, 'Su.', lit, 'Water.', 'A1', 'statement', 1, 1, '[1]', '[[1,0,1]]'];
    await db.prepare(upsertSentences([v('water.')])).run();
    await db.prepare("UPDATE sentences SET breakdown = '[1]' WHERE id = 7").run();
    await db.prepare(upsertSentences([v('water-new.')])).run();
    expect(await db.prepare('SELECT literal, breakdown FROM sentences WHERE id = 7').first()).toEqual({ literal: 'water-new.', breakdown: '[1]' });
  });
});

describe('changedBreakdowns', () => {
  it('returns rows whose breakdown changed since upload, in the given order, up to the cap', () => {
    const words = new Map([[1, 'a'], [2, 'b'], [3, 'c'], [4, 'd']]);
    const uploaded = new Map([[1, hashOf('a')], [2, hashOf('old')]]);
    expect(changedBreakdowns([4, 3, 2, 1, 9], words, uploaded, 10).map(r => r.id)).toEqual([4, 3, 2]);
    expect(changedBreakdowns([4, 3, 2, 1], words, uploaded, 2).map(r => r.id)).toEqual([4, 3]);
  });
  it('reads the column check output', () => {
    expect(hasBreakdownColumn('[{"results":[{"n":1}],"success":true}]')).toBe(true);
    expect(hasBreakdownColumn('[{"results":[{"n":0}],"success":true}]')).toBe(false);
    expect(() => hasBreakdownColumn('[{}]')).toThrow();
  });
});

describe('exportBreakdown', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cumle-bd-'));
    writeFileSync(join(dir, 'sentences.jsonl'), [{ id: 1, tr: 'Bir.', occ: [[1, 0, 1]] }, { id: 2, tr: 'İki.', occ: [[1, 5, 6]] }].map(x => JSON.stringify(x)).join('\n'));
    const d = new Database(join(dir, 'llm.sqlite'));
    d.run('CREATE TABLE results(id INTEGER PRIMARY KEY, level TEXT, type TEXT, literal TEXT, colloquial TEXT, model TEXT, batch TEXT, at TEXT)');
    d.run("INSERT INTO results VALUES (1,'B1','s','l','c','m','b','t'), (2,'A1','s','l','c','m','b','t')");
    d.run('CREATE TABLE uploaded(id INTEGER PRIMARY KEY, hash TEXT NOT NULL, at TEXT NOT NULL)');
    d.run("INSERT INTO uploaded VALUES (1,'h','t'), (2,'h','t')");
    d.run('CREATE TABLE breakdowns(id INTEGER PRIMARY KEY, words TEXT NOT NULL, model TEXT NOT NULL, batch TEXT NOT NULL, at TEXT NOT NULL)');
    d.run(`INSERT INTO breakdowns VALUES (1,'[{"w":"Bir"}]','m','b','t'), (2,'[{"w":"İki''"}]','m','b','t')`);
    d.close();
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('exits cleanly without writing anything when remote D1 has no breakdown column', () => {
    const calls: string[][] = [], logs: string[] = [];
    const d1 = (args: string[]) => { calls.push(args); return { exitCode: 0, out: 'wrangler banner\n[{"results":[{"n":0}],"success":true}]' }; };
    expect(exportBreakdown({ data: dir, apply: true, maxRows: 10, d1, log: s => logs.push(s) })).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--command');
    expect(logs.join()).toContain('no breakdown column');
  });

  it('uploads changed rows A1 first, records them, and sends nothing on the next run', () => {
    const calls: string[][] = [];
    const d1 = (args: string[]) => { calls.push(args); return { exitCode: 0, out: args.includes('--command') ? '[{"results":[{"n":1}]}]' : 'ok' }; };
    expect(exportBreakdown({ data: dir, apply: true, maxRows: 10, d1, log: () => {} })).toBe(0);
    expect(calls.map(c => c[0])).toEqual(['--json', '--yes']);
    expect(readFileSync(join(dir, 'upload-breakdown.sql'), 'utf8')).toBe(
      `UPDATE sentences SET breakdown = '[{"w":"İki''"}]' WHERE id = 2;\nUPDATE sentences SET breakdown = '[{"w":"Bir"}]' WHERE id = 1;`);
    calls.length = 0;
    expect(exportBreakdown({ data: dir, apply: true, maxRows: 10, d1, log: () => {} })).toBe(0);
    expect(calls.map(c => c[0])).toEqual(['--json']);
  });
});
