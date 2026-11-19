// Pure helpers for the word-breakdown pipeline: tokens, the prompt, result validation, and A1-first batching.
import { LEVELS, parseRows, tooManyBad } from './llm';
import type { Sentence } from './plan';

export type Word = { w: string; base: string; meaning: string; parts: string };
export type BdItem = { n: number; id: number; tr: string; literal: string; colloquial: string };
export type BdBatch = { name: string; items: BdItem[] };

// A word as written: a whitespace-separated piece of tr with its surrounding punctuation stripped (Leyla'nın keeps its apostrophe).
// Punctuation-only pieces (`...`, `-`) are not words. The UI splits tr the same way to find a tapped word's card.
export function written(text: string): string[] {
  return text.split(/\s+/).map(t => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);
}

// The comparison form: Turkish-aware lowercase, apostrophes removed (the model sometimes writes Leylayı for Leyla'yı; the
// sentence dedupe key in srt.ts treats them as one word too).
export function tokens(text: string): string[] {
  return written(text).map(t => t.toLocaleLowerCase('tr').replace(/['’‘]/g, ''));
}

export const PROMPT = `You write word cards for an A1 English-speaking learner of Turkish, for sentences from the TV comedy "Leyla ile Mecnun". Each input has the Turkish sentence (tr) plus its existing word-by-word gloss (literal) and natural English (colloquial); stay consistent with them.
For every spoken word of tr, in order, give one object: "w" the exact word as written (without punctuation), "base" its dictionary form (verbs as the -mek/-mak infinitive, nouns in the nominative), "meaning" what this word means in this sentence in 1 to 6 English words, and "parts" a short plain-English note on its endings (e.g. "git- go + -iyor present + -sun you"), or "" when it has none. Names get meaning "(name)". Treat idioms by giving each word its own entry and the combined meaning in the last word's parts.
Return ONLY a JSON array, one object per input in the same order: [{"n":1,"words":[{"w":"...","base":"...","meaning":"...","parts":"..."}]}]. No prose, no code fences.

Input:
`;

export function buildBreakdownPrompt(items: BdItem[]): string {
  return PROMPT + JSON.stringify(items.map(({ n, tr, literal, colloquial }) => ({ n, tr, literal, colloquial })));
}

// Other characters are ignored except between two digits: a stutter (`bu-bu`) or a suffix after a quote (`sedasız"dır`,
// `dedim?"i`) matches the model's `bubu` or `sedasızdır`, and an invisible soft hyphen or zero-width space inside a word is
// ignored, but `6+2`, `49,7`, `2.5`, `1/2`, and `9:30` must be written as they are.
const loose = (t: string) => t.replace(/[^\p{L}\p{N}]+/gu, (m, i: number) => /\p{N}/u.test(t[i - 1] ?? '') && /\p{N}/u.test(t[i + m.length] ?? '') ? m : '');

// The model's entries for one sentence, or null unless each w is one token and together they are the sentence's tokens in order,
// and every entry has a non-empty w, base, and meaning. w is stored as written in tr. No length caps (Hanif).
export function checkWords(tr: string, words: unknown): Word[] | null {
  if (!Array.isArray(words)) return null;
  const asWritten = written(tr), want = tokens(tr), out: Word[] = [];
  if (words.length !== want.length) return null;
  for (let i = 0; i < words.length; i++) {
    const x = words[i];
    if (!x || typeof x !== 'object') return null;
    const raw = String(x.w ?? '').trim(), base = String(x.base ?? '').trim(), meaning = String(x.meaning ?? '').trim();
    const t = tokens(raw);
    if (t.length !== 1 || loose(t[0]) !== loose(want[i]) || !base || !meaning) return null;
    out.push({ w: asWritten[i], base, meaning, parts: String(x.parts ?? '').trim() });
  }
  return out;
}

// A batch's valid rows and the ids whose own entry failed validation. error is set when the batch is rejected as a whole
// (more than 10% failed, like parseResult); then nothing is stored. Output that isn't a JSON array at all (truncated, prose)
// is undecodable: no sentence's entry can be blamed, so failed is empty.
export function validateBreakdown(text: string, items: BdItem[]): { rows: { id: number; words: Word[] }[]; failed: number[]; error?: string; undecodable?: true } {
  let byN: Map<number, any>;
  try { byN = parseRows(text); } catch (e) { return { rows: [], failed: [], error: `undecodable output: ${String(e).slice(0, 280)}`, undecodable: true }; }
  const rows: { id: number; words: Word[] }[] = [], failed: number[] = [];
  for (const item of items) {
    const words = checkWords(item.tr, byN.get(item.n)?.words);
    if (words) rows.push({ id: item.id, words }); else failed.push(item.id);
  }
  if (tooManyBad(failed.length, items.length)) return { rows: [], failed, error: `${failed.length} of ${items.length} breakdowns invalid or missing` };
  return { rows, failed };
}

// Sentences in upload and generation order: A1 first, then A2 ... C2, each level in episode and subtitle order.
// Sentences without a level (not translated) are left out.
export function levelOrder<T extends Sentence>(all: T[], levels: Map<number, string>): T[] {
  const rank = (id: number) => LEVELS.indexOf(levels.get(id) as any);
  return all.filter(s => rank(s.id) >= 0).map((s, i) => ({ s, i, r: rank(s.id) }))
    .sort((a, b) => a.r - b.r || a.s.occ[0][0] - b.s.occ[0][0] || a.s.occ[0][1] - b.s.occ[0][1] || a.i - b.i).map(x => x.s);
}

// Pending sentences (no breakdown yet) in batches of at most maxWords tokens and maxItems sentences.
// A single sentence longer than maxWords gets a batch of its own.
export function planBreakdown(all: Sentence[], results: Map<number, { level: string; literal: string; colloquial: string }>,
  done: Set<number>, opts: { maxWords: number; maxItems: number }): BdBatch[] {
  const levels = new Map([...results].map(([id, r]) => [id, r.level]));
  const batches: BdBatch[] = [];
  let cur: BdItem[] = [], words = 0, level = '';
  const flush = () => { if (cur.length) batches.push({ name: `bd-${level}-${String(batches.length + 1).padStart(4, '0')}-${cur[0].id}`, items: cur }); cur = []; words = 0; };
  for (const s of levelOrder(all, levels)) {
    if (done.has(s.id)) continue;
    const r = results.get(s.id)!, n = tokens(s.tr).length;
    if (r.level !== level || cur.length >= opts.maxItems || (cur.length && words + n > opts.maxWords)) { flush(); level = r.level; }
    cur.push({ n: cur.length + 1, id: s.id, tr: s.tr, literal: r.literal, colloquial: r.colloquial });
    words += n;
  }
  flush();
  return batches;
}
