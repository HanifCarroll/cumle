// Builds data/sentences.jsonl from every Leyla ile Mecnun .tr.srt (and data/en-cues.json for LLM context).
// Usage: bun pipeline/extract.ts [sourceDir]
import { readdirSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { parseSrt, sentences, sentenceKey, sentenceId, wordCount } from './srt';

const root = process.argv[2] ?? join(homedir(), 'Documents/Video/Leyla ile Mecnun');
type Row = { id: number; key: string; tr: string; words: number; occ: [number, number, number][]; forms: Record<string, number> };
const rows = new Map<string, Row>();
const en: Record<number, [number, number, string][]> = {};
let files = 0, raw = 0;

for (const season of readdirSync(root).filter(d => d.startsWith('Season')).sort()) {
  const dir = join(root, season);
  for (const file of readdirSync(dir).filter(f => f.endsWith('.tr.srt')).sort()) {
    const ep = Number(file.slice(0, 3));
    if (!Number.isInteger(ep)) throw new Error(`no episode number: ${file}`);
    files++;
    for (const s of sentences(parseSrt(readFileSync(join(dir, file), 'utf8')))) {
      raw++;
      const key = sentenceKey(s.text);
      if (!key) continue;
      let row = rows.get(key);
      if (!row) rows.set(key, row = { id: await sentenceId(key), key, tr: s.text, words: wordCount(s.text), occ: [], forms: {} });
      if (!row.occ.some(o => o[0] === ep && o[1] === s.startMs)) row.occ.push([ep, s.startMs, s.endMs]); // "Ha. Ha." in one cue
      row.forms[s.text] = (row.forms[s.text] ?? 0) + 1;
    }
    const enFile = join(dir, file.replace('.tr.srt', '.en.srt'));
    if (existsSync(enFile)) en[ep] = parseSrt(readFileSync(enFile, 'utf8')).map(c => [c.startMs, c.endMs, c.lines.join(' ').replace(/<[^>]*>|\{[^}]*\}/g, '').trim()]);
  }
}

const ids = new Set<number>();
mkdirSync('data', { recursive: true });
const out = [...rows.values()].map(r => {
  if (ids.has(r.id)) throw new Error(`id collision: ${r.key}`);
  ids.add(r.id);
  const tr = Object.entries(r.forms).sort((a, b) => b[1] - a[1])[0][0];
  return JSON.stringify({ id: r.id, tr, words: r.words, occ: r.occ });
});
writeFileSync('data/sentences.jsonl', out.join('\n') + '\n');
writeFileSync('data/en-cues.json', JSON.stringify(en));
console.log(JSON.stringify({ files, sentencesInSubtitles: raw, unique: rows.size, episodesWithEnglish: Object.keys(en).length }));
