// Turns a breakdown entry's free-text `parts` ("-lar plural + -ı her + -yla with; note") into a root-and-endings split
// of the written word, for the word card. The split is shown only when the pieces rebuild the word; otherwise the text is.
export type Ending = { text: string; meaning: string };
export type Explained = {
  // The written word cut into its root and endings, in order; null when `parts` has no endings or they don't fit the word.
  split: { root: string; rootMeaning: string; endings: Ending[] } | null;
  // `parts` as plain text (without the note), shown when there is no split. Empty when there is nothing to say.
  text: string;
  // What follows the endings: an idiom's combined meaning, or a remark.
  note: string;
};

const APOSTROPHE = /['’‘]/g;
// Letters Turkish puts between a vowel-final stem and a vowel-initial ending; the model often leaves them out of the ending.
const BUFFERS = 'yns';
// A stem's last consonant softens before a vowel (kitap → kitabı), and its last vowel narrows before -yor (iste- → istiyor).
const SOFT: Record<string, string> = { p: 'b', ç: 'c', t: 'd', k: 'ğg' };
const NARROW: Record<string, string> = { a: 'ıu', e: 'iü' };
const lower = (s: string) => s.toLocaleLowerCase('tr').replace(APOSTROPHE, '');
const tidy = (s: string) => s.trim().replace(/^(?:[:=,]|means\b)\s*/, '').replace(/[.,;]$/, '').replace(/^["“‘'](.*)["”’']$/, '$1').trim();

// Whether `piece` (as the model wrote it) is what the word has at that spot, allowing a softened last consonant.
function same(piece: string, written: string, narrow = false): boolean {
  if (piece.length !== written.length || !piece) return false;
  const last = piece.length - 1, a = piece[last], b = written[last];
  return piece.slice(0, last) === written.slice(0, last) && (a === b || (SOFT[a] ?? '').includes(b) || (narrow && (NARROW[a] ?? '').includes(b)));
}

type Piece = { kind: 'root' | 'ending'; text: string; meaning: string };

// "-ya to or into" → an ending; "çık- go out" or a leading "ben I" → the root. Anything else can't be placed.
function piece(raw: string, first: boolean): Piece | null {
  const s = raw.trim();
  let m = s.match(/^[-‑–]\s?([\p{L}'’‘]+)-?(?=$|[\s:=,])(.*)$/u);
  if (m) return { kind: 'ending', text: m[1], meaning: tidy(m[2]) };
  // "linking y": a buffer letter the model named in words.
  m = s.match(/^link(?:ing)? -?([yns])-?$/i);
  if (m) return { kind: 'ending', text: m[1].toLowerCase(), meaning: 'linking sound' };
  if (!first) return null;
  m = s.match(/^([\p{L}'’‘]+)-(?=$|[\s:=,])(.*)$/u) ?? s.match(/^([\p{L}'’‘]+)(\s.*)$/u);
  return m ? { kind: 'root', text: m[1], meaning: tidy(m[2]) } : null;
}

export function explain(word: string, parts: string, base = ''): Explained {
  const all = parts.trim();
  if (!all) return { split: null, text: '', note: '' };
  // The note starts at the first ";" that isn't followed by another ending, or at a sentence end.
  let main = all, note = '';
  const cut = all.search(/;(?!\s*[-‑–]\p{L})|[.!?]["”’']?\s+(?=\p{Lu}|["“‘'])/u);
  if (cut >= 0) { main = all.slice(0, all[cut] === ';' ? cut : cut + 1); note = all.slice(cut + 1).trim(); }
  const fallback: Explained = { split: null, text: tidy(main) ? main.trim() : '', note };

  const pieces = main.split(/\s+\+\s+|[,;]\s+(?=[-‑–]\p{L})/u).map((p, i) => piece(p, i === 0));
  if (pieces.some(p => !p)) return fallback;
  const rootPiece = pieces[0]!.kind === 'root' ? pieces[0]! : null;
  const endings = (rootPiece ? pieces.slice(1) : pieces) as Piece[];
  if (!endings.length || endings.some(e => e.kind !== 'ending')) return fallback;

  // Match on the word's letters only, remembering where each sits in the written word (apostrophes stay with what precedes them).
  const at: number[] = [];
  for (let i = 0; i < word.length; i++) if (!/['’‘]/.test(word[i])) at.push(i);
  const letters = at.map(i => word[i].toLocaleLowerCase('tr')).join('');
  if (letters.length !== at.length) return fallback;

  // From the last ending back to the first: each must sit right before the next, or with one buffer letter between them.
  const starts: number[] = [];
  let pos = letters.length;
  for (let k = endings.length - 1; k >= 0; k--) {
    const e = lower(endings[k].text);
    const fits = (end: number) => end - e.length >= 0 && same(e, letters.slice(end - e.length, end));
    if (!fits(pos)) {
      if (k === endings.length - 1 || !BUFFERS.includes(letters[pos - 1] ?? ' ') || !fits(pos - 1)) return fallback;
      starts[k + 1] = --pos;
    }
    pos -= e.length;
    starts[k] = pos;
  }
  // What is left is the root. With a root piece (or the dictionary form) to compare, a buffer letter joins the first ending.
  let rest = letters.slice(0, pos);
  const named = rootPiece ? lower(rootPiece.text) : '';
  const stem = named || lower(base).replace(/m[ae]k$/, '');
  const dropped = named.length - rest.length === 1 && named.startsWith(rest) && 'aeıioöuü'.includes(named[named.length - 1]);
  if (stem && rest.length === stem.length + 1 && BUFFERS.includes(rest[rest.length - 1]) && same(stem, rest.slice(0, -1), true)) { starts[0] = --pos; rest = rest.slice(0, -1); }
  if (!rest || (named && !same(named, rest, true) && !dropped)) return fallback;

  const cutAt = (k: number) => (k < at.length ? at[k] : word.length);
  return {
    split: {
      root: word.slice(0, cutAt(starts[0])),
      rootMeaning: rootPiece?.meaning ?? '',
      endings: endings.map((e, k) => ({ text: word.slice(cutAt(starts[k]), k + 1 < endings.length ? cutAt(starts[k + 1]) : word.length), meaning: e.meaning })),
    },
    text: '',
    note,
  };
}
