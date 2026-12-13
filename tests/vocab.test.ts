import { describe, expect, it } from 'bun:test';
import { extractLemmas, normalizeLemma, rankSmartPool, scoreSmartCard } from '../src/shared/vocab';

describe('vocab normalization & extraction', () => {
  it('lowercases in Turkish locale and strips apostrophes/punctuation', () => {
    expect(normalizeLemma("İstanbul'da")).toBe('istanbulda');
    expect(normalizeLemma('İyi?')).toBe('iyi');
    expect(normalizeLemma('123!')).toBe('');
  });

  it('extracts deduplicated lemmas preferring base form', () => {
    const lemmas = extractLemmas([
      { w: 'Eve', base: 'ev', meaning: 'to home' },
      { w: 'gidiyorum', base: 'gitmek', meaning: 'going' },
      { w: 'ev', base: 'ev', meaning: 'home' },
    ]);
    expect(lemmas).toEqual(['ev', 'gitmek']);
  });
});

describe('smart i+1 scoring & ranking', () => {
  const ranks = new Map([['gitmek', 5], ['su', 8], ['ekmek', 40], ['nadiren', 800]]);

  it('ranks i+1 (1 unknown word) before 0-unknown and 2-unknown cards', () => {
    const known = new Set(['ev', 'ben']);
    const i1 = scoreSmartCard(['ev', 'su'], known, ranks, 2);
    const allKnown = scoreSmartCard(['ev', 'ben'], known, ranks, 2);
    const i2 = scoreSmartCard(['ekmek', 'su'], known, ranks, 2);
    expect(i1.bucket).toBe(0);
    expect(allKnown.bucket).toBe(1);
    expect(i2.bucket).toBe(2);
  });

  it('breaks i+1 ties by highest corpus frequency first and caps repeated single target lemma', () => {
    const known = new Set(['ev']);
    const ranked = rankSmartPool([
      { id: 1, words: 2, lemmas: ['ev', 'nadiren'], item: 'rare' },
      { id: 2, words: 2, lemmas: ['ev', 'su'], item: 'su-1' },
      { id: 3, words: 2, lemmas: ['ev', 'su'], item: 'su-2' },
      { id: 4, words: 2, lemmas: ['ev', 'su'], item: 'su-3' },
      { id: 5, words: 2, lemmas: ['ev', 'gitmek'], item: 'gitmek-1' },
    ], known, ranks, 4);
    expect(ranked.map(r => r.item)).toEqual(['gitmek-1', 'su-1', 'rare', 'su-2']);
  });


  it('never places two i+1 cards for the same target lemma back-to-back when another lemma is available', () => {
    const known = new Set(['ev']);
    const ranked = rankSmartPool([
      { id: 1, words: 2, lemmas: ['ev', 'gitmek'], item: 'g-1' },
      { id: 2, words: 2, lemmas: ['ev', 'gitmek'], item: 'g-2' },
      { id: 3, words: 2, lemmas: ['ev', 'su'], item: 's-1' },
      { id: 4, words: 2, lemmas: ['ev', 'su'], item: 's-2' },
    ], known, ranks, 4);
    expect(ranked.map(r => r.item)).toEqual(['g-1', 's-1', 'g-2', 's-2']);
  });

  it('prefers multi-word sentences over 1-word cards for the same unknown lemma', () => {
    const known = new Set(['ev']);
    const ranked = rankSmartPool([
      { id: 1, words: 1, lemmas: ['su'], item: 'one-word' },
      { id: 2, words: 3, lemmas: ['ev', 'su'], item: 'multi-word' },
    ], known, ranks, 2);
    expect(ranked.map(r => r.item)).toEqual(['multi-word', 'one-word']);
  });
});
