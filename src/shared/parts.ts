// Turns a breakdown entry's free-text `parts` ("-lar plural + -ı her + -yla with; note") into a root-and-endings split
// of the written word, for the word card. The split is shown only when the pieces rebuild the word; otherwise the text is.
export type Ending = { text: string; meaning: string };
export type Explained = {
  // The written word cut into its root and endings, in order; null when `parts` has no endings, they don't fit the word,
  // or the root they leave is not the dictionary form.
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
const tidy = (s: string) => s.trim().replace(/^(?:[:=,]|means\b)\s*/, '').replace(/[.,;]$/, '').replace(/^["“‘'(](.*)["”’')]$/, '$1').trim();

// Whether `piece` (as the model wrote it) is what the word has at that spot, allowing a softened last consonant.
function same(piece: string, written: string, narrow = false): boolean {
  if (piece.length !== written.length || !piece) return false;
  const last = piece.length - 1, a = piece[last], b = written[last];
  return piece.slice(0, last) === written.slice(0, last) && (a === b || (SOFT[a] ?? '').includes(b) || (narrow && (NARROW[a] ?? '').includes(b)));
}

type Piece = { kind: 'root' | 'ending'; text: string; meaning: string };
const ENDING = /^[-‑–]\s?([\p{L}'’‘]+)-?(?=$|[\s:=,])(.*)$/u;
const MENTION = /(?:^|\s)[-‑–]([\p{L}'’‘]+)-?(?=$|[\s:=,])/gu;

// "-ya to or into" → an ending; "çık- go out" or a leading "ben I" → the root. Anything else can't be placed.
function piece(raw: string, first: boolean): Piece[] | null {
  const s = raw.trim();
  let m = s.match(ENDING);
  if (m) {
    // "-n- links o to -u, which marks the object": a linking letter described by the ending it leads to is two endings.
    const more = [...m[2].matchAll(MENTION)];
    if (more.length && !(BUFFERS.includes(m[1].toLowerCase()) && more.length === 1)) return null;
    if (!more.length) return [{ kind: 'ending', text: m[1], meaning: tidy(m[2]) }];
    const after = tidy(m[2].slice(more[0].index + more[0][0].length)).replace(/^(?:which|that|meaning)\s+/, '');
    return [{ kind: 'ending', text: m[1], meaning: 'linking sound' }, { kind: 'ending', text: more[0][1], meaning: after }];
  }
  // "linking y": a buffer letter the model named in words.
  m = s.match(/^link(?:ing)? -?([yns])-?$/i);
  if (m) return [{ kind: 'ending', text: m[1].toLowerCase(), meaning: 'linking sound' }];
  if (!first) return null;
  m = s.match(/^([\p{L}'’‘]+)-(?=$|[\s:=,])(.*)$/u) ?? s.match(/^([\p{L}'’‘]+)(\s.*)$/u);
  return m ? [{ kind: 'root', text: m[1], meaning: tidy(m[2]) }] : null;
}

// Where each ending starts when the endings, in order, cover the word from `from` to its end; null when they don't.
// One buffer letter the model left out may sit before an ending, and joins it. narrow[k] lets ending k's last vowel narrow.
function tile(letters: string, from: number, endings: string[], narrow: boolean[]): number[] | null {
  if (!endings.length) return from === letters.length ? [] : null;
  const e = endings[0];
  for (const skip of [0, 1]) {
    if (skip && !BUFFERS.includes(letters[from] ?? ' ')) continue;
    const end = from + skip + e.length;
    if (!same(e, letters.slice(from + skip, end), narrow[0])) continue;
    const rest = tile(letters, end, endings.slice(1), narrow.slice(1));
    if (rest) return [from, ...rest];
  }
  return null;
}

const VOWELS = 'aeıioöuü';
const endsInVowel = (s: string) => VOWELS.includes(s[s.length - 1] ?? ' ');

export function explain(word: string, parts: string, base = ''): Explained {
  const all = parts.trim();
  if (!all) return { split: null, text: '', note: '' };
  // The note starts at the first ";" that isn't followed by another ending, or at a sentence end.
  let main = all, note = '';
  const cut = all.search(/;(?!\s*[-‑–]\p{L})|[.!?]["”’']?\s+(?=\p{Lu}|["“‘'])/u);
  if (cut >= 0) { main = all.slice(0, all[cut] === ';' ? cut : cut + 1); note = all.slice(cut + 1).trim(); }
  const fallback: Explained = { split: null, text: tidy(main) ? main.trim() : '', note };

  const parsed = main.split(/\s+\+\s+|[,;]\s+(?=[-‑–]\p{L})/u).map((p, i) => piece(p, i === 0));
  if (parsed.some(p => !p)) return fallback;
  const pieces = parsed.flat() as Piece[];
  const rootPiece = pieces[0].kind === 'root' ? pieces[0] : null;
  const endings = rootPiece ? pieces.slice(1) : pieces;
  if (!endings.length || endings.some(e => e.kind !== 'ending')) return fallback;

  // Match on the word's letters only, remembering where each sits in the written word (apostrophes stay with what precedes them).
  const at: number[] = [];
  for (let i = 0; i < word.length; i++) if (!/['’‘]/.test(word[i])) at.push(i);
  const letters = at.map(i => word[i].toLocaleLowerCase('tr')).join('');
  if (letters.length !== at.length) return fallback;

  // The root is known before the cut: the one the note names, else the dictionary form (a verb's without -mek or -mak).
  // The word must start with it, allowing a softened last consonant. A cut that merely rebuilds the spelling could put the boundary in the wrong place (Bunda + n for bu + n + dan).
  const dict = lower(base);
  const verb = /m[ae]k$/.test(dict) ? dict.slice(0, -3) : '';
  const texts = endings.map(e => lower(e.text));
  let stems = rootPiece ? [lower(rootPiece.text)] : dict ? [dict, ...(verb ? [verb] : [])] : [];
  // A note that names the root without its last vowel before -iyor ("ist- want + -iyor") means the same vowel-final stem.
  if (rootPiece && endsInVowel(verb) && verb.slice(0, -1) === stems[0] && /^[ıiuü]yor/.test(texts[0])) stems = [verb];
  // Before -yor a piece that ends in a vowel keeps that vowel, written as the word has it (iste- → isti, -me → mi), and the
  // ending is "yor" even when the note writes -ıyor, -iyor, -uyor or -üyor. After a consonant the ending keeps its vowel (gel + iyor).
  let starts: number[] | null = null;
  for (const stem of stems) {
    const cut = [...texts], narrow = texts.map(() => false);
    let stemNarrows = false;
    for (let k = 0; k < cut.length; k++) {
      if (!/^[ıiuü]?yor/.test(cut[k]) || !endsInVowel(k ? cut[k - 1] : stem)) continue;
      cut[k] = cut[k].replace(/^[ıiuü](?=yor)/, '');
      if (k) narrow[k - 1] = true; else stemNarrows = true;
    }
    if (!same(stem, letters.slice(0, stem.length), stemNarrows)) continue;
    starts = tile(letters, stem.length, cut, narrow);
    if (starts) break;
  }
  if (!starts) return fallback;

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
