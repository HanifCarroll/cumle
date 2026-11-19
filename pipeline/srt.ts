// Parses .srt subtitles and turns cues into sentences. Rules are in SPEC.md, "Splitting".

export type Cue = { startMs: number; endMs: number; lines: string[] };
export type Sentence = { text: string; startMs: number; endMs: number };

const GAP_MS = 2000;
const LOWER_GAP_MS = 6000; // a lowercase start continues across a short sound-effect cue
const UPPER = /^[A-ZÇĞİÖŞÜÂÎÛ0-9"'“‘«]/;
const LETTER = /\p{L}/u;

function ms(t: string): number {
  const m = t.trim().match(/^(\d+):(\d+):(\d+)[,.](\d+)$/);
  if (!m) throw new Error(`bad timestamp: ${t}`);
  return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4].padEnd(3, '0').slice(0, 3);
}

export function parseSrt(src: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of src.replace(/^\uFEFF/, '').replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    cues.push({ startMs: ms(a), endMs: ms(b.trim().split(/\s/)[0]), lines: lines.slice(i + 1).filter(l => l.trim()) });
  }
  return cues;
}

type Piece = { text: string; turn: boolean };

// Cleans one cue into text pieces; `turn` marks a new speaker (dash or [Name]).
export function cleanCue(lines: string[]): Piece[] {
  const out: Piece[] = [];
  const joined = lines.join('\n').replace(/<[^>]*>|\{[^}]*\}/g, '')
    .replace(/\[[^\]]*\n[^\]]*\]/g, '') // multi-line [descriptions] are never speech
    .replace(/#[^#\n]*#?/g, ' '); // song lyrics are not dialogue
  for (const raw of joined.split('\n')) {
    if (/^\s*ALT ?YAZI\b/i.test(raw)) continue;
    let line = raw.replace(/\[[^\]]*$/, '').replace(/^\s*\[[^\]\[]*\[/, '[]').trim();
    let turn = false;
    for (;;) {
      const before = line;
      if (/^[-–—]\s*/.test(line) && !/^--/.test(line)) { turn = true; line = line.replace(/^[-–—]\s*/, ''); }
      if (/^\[[^\]]*\]\s*/.test(line)) { turn = true; line = line.replace(/^\[[^\]]*\]\s*/, ''); }
      if (line === before) break;
    }
    line = line.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (line) out.push({ text: line, turn });
  }
  return out;
}

// Splits text at sentence ends. The last element is the unfinished tail ('' if the text ended a sentence).
function splitEnds(text: string): string[] {
  const parts: string[] = [];
  const re = /(\.\.\.|…|--|[.!?]+)(["'”’»]?)(\s+|$)/g;
  let start = 0, m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const end = m.index + m[1].length + m[2].length;
    const rest = text.slice(end).trimStart();
    const hesitation = m[1] === '...' || m[1] === '…' || m[1] === '--';
    // A hesitation at the very end stays open; the next piece decides (see endsInHesitation).
    const ends = rest === '' ? !hesitation : hesitation ? /^[A-ZÇĞİÖŞÜ]/.test(rest) : UPPER.test(rest) || /^[-–—]/.test(rest);
    if (!ends) continue;
    parts.push(text.slice(start, end).trim());
    start = end;
  }
  parts.push(text.slice(start).trim());
  return parts;
}

export function sentences(cues: Cue[]): Sentence[] {
  const out: Sentence[] = [];
  let open: { parts: string[]; startMs: number; endMs: number } | null = null;
  let lastEnd = -Infinity;
  const close = () => {
    if (open) {
      const text = open.parts.join(' ').replace(/\s+/g, ' ').trim();
      if (LETTER.test(text)) out.push({ text, startMs: open.startMs, endMs: open.endMs });
    }
    open = null;
  };
  for (const cue of cues) {
    const pieces = cleanCue(cue.lines);
    if (!pieces.length) continue; // music or a sound effect; the gap rule decides
    const gap = cue.startMs - lastEnd;
    if (gap > (/^[a-zçğıöşü]/.test(pieces[0].text) ? LOWER_GAP_MS : GAP_MS)) close();
    lastEnd = cue.endMs;
    pieces.forEach((p, i) => {
      // The first dashed line of a cue may finish a sentence left open by the previous cue.
      const continues = i === 0 && open && /^[a-zçğıöşü]/.test(p.text);
      if (p.turn && !continues) close();
      if (open && endsInHesitation(open) && /^[A-ZÇĞİÖŞÜ]/.test(p.text)) close();
      const parts = splitEnds(p.text);
      parts.forEach((s, j) => {
        if (s) {
          open ??= { parts: [], startMs: cue.startMs, endMs: cue.endMs };
          open.parts.push(s.replace(/^[-–—]\s*/, ''));
          open.endMs = cue.endMs;
        }
        if (j < parts.length - 1) close();
      });
    });
  }
  close();
  return out;
}

// True when the open sentence ends in a hesitation mark, so a capitalized next piece starts a new sentence.
function endsInHesitation(open: { parts: string[] }): boolean {
  const last = open.parts[open.parts.length - 1] ?? '';
  return /(\.\.\.|…|--)["'”’»]?$/.test(last);
}

// Dedupe key: Turkish lowercase, apostrophes removed (Ali'nin is one word), other punctuation as spaces.
// Persisted IDs hash this key: changing it needs a migration.
export function sentenceKey(text: string): string {
  return text.toLocaleLowerCase('tr').replace(/['’‘]/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

export async function sentenceId(key: string): Promise<number> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)));
  const hex = [...hash.slice(0, 7)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 13);
  return parseInt(hex, 16);
}

// Display cleanup for a sentence's chosen tr (applied after its key and id are computed, so ids never move): a missing space
// after sentence punctuation or a comma between a word and a letter (`come.Yeter`, `çok...Oo`; never `49,7` or a leading `...`),
// a speaker label left at the start (`Yavuz] `, `Kahkaha efekti] `, `(Mecnun) `), and Windows-1252 quotes decoded as C1
// control characters (`Messi\u0092yi` shows as `Messi’yi`).
const CP1252: Record<string, string> = { '\u0091': '‘', '\u0092': '’', '\u0093': '“', '\u0094': '”' };
export function cleanTr(tr: string): string {
  return tr.replace(/[\u0091-\u0094]/g, c => CP1252[c]).replace(/^(?:\p{Lu}\p{L}*(?: \p{Ll}+)?\]|\(\p{Lu}\p{L}*\))\s+(?=\S)/u, '')
    .replace(/(?<=[\p{L}\p{N}])([.!?…]+|,)(?=\p{L})/gu, '$1 ');
}

export function wordCount(text: string): number { return sentenceKey(text).split(' ').filter(Boolean).length; }

