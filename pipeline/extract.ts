// Builds data/sentences.jsonl from .tr.srt subtitle files (and data/en-cues.json for LLM context).
// The display text tr gets cleanTr, then a hand fix from data/tr-fixes.json ({"<id>": "fixed tr"}) for one-off subtitle typos
// no rule should guess (required: <data>/tr-fixes.json, never the cwd's). Neither changes a sentence's key or id.
// Usage: bun pipeline/extract.ts [sourceDir] [--out dir (default data)] [--data dir holding tr-fixes.json (default: the out dir)] [--allow-missing-fixes]
import { readdirSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { cleanTr, parseSrt, sentences, sentenceKey, sentenceId, wordCount } from './srt';

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const outDir = arg('--out') ?? 'data', fixesFile = join(arg('--data') ?? outDir, 'tr-fixes.json');
const allowMissingFixes = process.argv.includes('--allow-missing-fixes');
const root = process.argv.slice(2).find((a, i, all) => !a.startsWith('--') && !['--out', '--data'].includes(all[i - 1])) ?? process.env.CUMLE_VIDEO_DIR ?? join(homedir(), 'Documents/Video/Leyla ile Mecnun');
// Without the hand fixes, edited tr values would revert and no longer fit their stored breakdowns: require tr-fixes.json unless --allow-missing-fixes is passed.
if (!existsSync(fixesFile) && !allowMissingFixes) { console.error(`STOPPED: ${fixesFile} is missing (hand fixes for subtitle typos); pass --data <dir that has it> or --allow-missing-fixes`); process.exit(1); }
const fixes: Record<string, string> = existsSync(fixesFile) ? JSON.parse(readFileSync(fixesFile, 'utf8')) : {};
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
mkdirSync(outDir, { recursive: true });
const out = [...rows.values()].map(r => {
  if (ids.has(r.id)) throw new Error(`id collision: ${r.key}`);
  ids.add(r.id);
  const tr = fixes[r.id] ?? cleanTr(Object.entries(r.forms).sort((a, b) => b[1] - a[1])[0][0]);
  return JSON.stringify({ id: r.id, tr, words: r.words, occ: r.occ });
});
const unused = Object.keys(fixes).filter(id => !ids.has(Number(id)));
if (unused.length) throw new Error(`${fixesFile} has ids that are not sentences: ${unused.join(', ')}`);
writeFileSync(join(outDir, 'sentences.jsonl'), out.join('\n') + '\n');
writeFileSync(join(outDir, 'en-cues.json'), JSON.stringify(en));
console.log(JSON.stringify({ files, sentencesInSubtitles: raw, unique: rows.size, episodesWithEnglish: Object.keys(en).length }));
