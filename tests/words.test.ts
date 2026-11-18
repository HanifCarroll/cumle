import { describe, expect, it } from 'bun:test';
import { pieces, words } from '../src/words';

// Synthetic sentences only. The rule must match the breakdown pipeline's (pipeline/words.ts): entry i belongs to word i.
describe('word splitting', () => {
  it('strips punctuation around a word and keeps it inside one', () => {
    expect(words("Leyla'nın e-postası geldi mi?")).toEqual(["Leyla'nın", 'e-postası', 'geldi', 'mi']);
    expect(words('"Tamam," dedi.')).toEqual(['Tamam', 'dedi']);
  });
  it('strips a trailing ellipsis', () => {
    expect(words('Ben şimdi... Yani…')).toEqual(['Ben', 'şimdi', 'Yani']);
  });
  it('drops a lone dash and other punctuation-only pieces', () => {
    expect(words('Evet - hayır -- 3 ?!')).toEqual(['Evet', 'hayır', '3']);
    expect(words(' - ')).toEqual([]);
  });
  it('keeps the punctuation for display, so the pieces rebuild the sentence', () => {
    const text = '-Sekiz... "sekize" var mı? - Yok.';
    expect(pieces(text).map(p => p.pre + p.word + p.post).join(' ')).toBe(text);
    expect(pieces(text)[0]).toEqual({ pre: '-', word: 'Sekiz', post: '...' });
  });
});
