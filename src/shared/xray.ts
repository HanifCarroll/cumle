// Ending X-Ray helper highlighting stems and suffixes inline across a sentence.
import { isGrammarTag, type BreakdownEntry, type GrammarTagId } from './grammar';
import { explain } from './parts';
import { pieces } from './words';

export type XrayToken = {
  pre: string;
  word: string;
  post: string;
  wordIndex: number; // -1 for punctuation-only token
  root: string;
  endingsText: string;
  endingsMeaning: string;
  isTarget: boolean;
};

const lower = (s: string) => s.toLocaleLowerCase('tr').replace(/['’‘]/g, '');

function endingMatchesTag(word: string, base: string, parts: string, endingsText: string, tag?: GrammarTagId): boolean {
  if (!tag || !isGrammarTag(tag)) return false;
  const w = lower(word), b = lower(base), p = lower(parts), e = lower(endingsText);
  switch (tag) {
    case 'not-me':
      return (!/[ae]m[ae]/.test(e) && (/^m(?:[ae]z|[aeıiuü])$/.test(e) || (/m[ae]z$/.test(e) && !/[ae]m[ae]z$/.test(w)))) ||
        (/(?:mak|mek)$/.test(b) && !/[ae]m[ae]/.test(p) && /\b(?:not|negat)\b/.test(p) && /[-‑–]\s?m[aeıiuü]/.test(p));
    case 'present-iyor':
      return /[ıiuü]?yor/.test(e) || (/(?:mak|mek)$/.test(b) && /[ıiuü]yor/.test(w));
    case 'past-di':
      return /^[dt][ıiuü]$/.test(e) || (/(?:mak|mek)$/.test(b) && /(?:^|\s|\+)[-‑–]\s?[dt][ıiuü](?=$|[\s:=,;+])/.test(p) && /\bpast\b/.test(p));
    case 'future-ecek':
      return /[ae]c[ae][kğ]/.test(e) || (/(?:mak|mek)$/.test(b) && /[ae]c[ae][kğ]/.test(w));
    case 'question-mi':
      return /^m[ıiuü](?:y[ıiuü]m|s[ıiuü]n|y[ıiuü]z|s[ıiuü]n[ıiuü]z|l[ae]r|yd[ıiuü]|ym[ıiuü]ş|d[ıiuü]r)?$/.test(w) || /\b(?:question particle|yes\/no question)\b/.test(p);
    case 'object-i':
      return /^(?:y|n)?[ıiuü]$/.test(e) || /(?:^|\s|\+)[-‑–]?(?:y|n)?[ıiuü]\b/.test(p) && /\b(?:object|accusative|definite)\b/.test(p);
    case 'to-e':
      return /^(?:y|n)?[ae]$/.test(e) || ['bana', 'sana', 'ona', 'buna', 'şuna', 'bize', 'size', 'onlara', 'nereye', 'buraya', 'oraya'].includes(w);
    case 'in-de':
      return /^(?:n)?[dt][ae]$/.test(e);
    case 'from-den':
      return /^(?:n)?[dt][ae]n$/.test(e);
    case 'let-me-eyim':
      return /(?:y)?[ae](?:y[ıi]m|l[ıi]m)/.test(e);
    case 'can-ebil':
      return /[ae]bil/.test(e) || /[ae]bil/.test(w);
    case 'cant-eme':
      return /[ae]m[ae]/.test(e) || (/(?:mak|mek)$/.test(b) && /[ae]m(?:[ae]z|[ae]m|[ıi]yor|ed[ıi]|ad[ıi]|eyec|ayac)/.test(w));
    case 'have-to-lazim':
      return ['lazım', 'gerek', 'gerekiyor', 'gerekir', 'gerekti'].includes(w) || /(?:mal[ıi]|mel[ıi])/.test(e) || /m[ae]m/.test(e);
    case 'reported-mis':
      return /m[ıiuü]ş/.test(e) || /m[ıiuü]ş/.test(w);
    case 'clause-dik':
      return /[dt][ıiuü][kğ]/.test(e);
    case 'participle-en':
      return /(?:y)?[ae]n/.test(e) && /\b(?:who|which|that|one|participle)\b/.test(p);
    case 'when-ince':
      return /[ıiuü]nc[ae]/.test(e);
    case 'while-ken':
      return /ken/.test(e) || /ken$/.test(w);
    case 'and-then-ip':
      return /(?:y)?[ıiuü]p$/.test(e);
    case 'purpose-mek-icin':
      return w === 'için' || /m[ae]k$/.test(e) || /m[ae]ğ[ae]/.test(e);
    case 'if-se':
      return /(?:y)?s[ae]/.test(e);
  }
}

export function xraySentence(tr: string, breakdown: BreakdownEntry[] | null, activeTag?: GrammarTagId): XrayToken[] {
  const toks = pieces(tr);
  const wordCount = toks.filter(p => p.word).length;
  const aligned = breakdown && breakdown.length === wordCount ? breakdown : null;
  const out: XrayToken[] = [];
  let wi = 0;

  for (const tok of toks) {
    if (!tok.word) {
      out.push({ pre: tok.pre, word: '', post: tok.post, wordIndex: -1, root: '', endingsText: '', endingsMeaning: '', isTarget: false });
      continue;
    }
    const idx = wi++;
    const entry = aligned ? aligned[idx] : null;
    if (!entry) {
      out.push({ pre: tok.pre, word: tok.word, post: tok.post, wordIndex: idx, root: tok.word, endingsText: '', endingsMeaning: '', isTarget: false });
      continue;
    }

    const x = entry.parts ? explain(tok.word, entry.parts, entry.base ?? '') : { split: null, text: '', note: '' };
    const root = x.split ? x.split.root : tok.word;
    const endingsText = x.split ? tok.word.slice(x.split.root.length) : '';
    const endingsMeaning = x.split ? x.split.endings.map(e => e.meaning).filter(Boolean).join(' + ') : '';
    const isTarget = endingMatchesTag(tok.word, entry.base ?? '', entry.parts ?? '', endingsText, activeTag);

    out.push({
      pre: tok.pre,
      word: tok.word,
      post: tok.post,
      wordIndex: idx,
      root,
      endingsText,
      endingsMeaning,
      isTarget,
    });
  }
  return out;
}
