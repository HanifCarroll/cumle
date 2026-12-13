import { describe, expect, it } from 'bun:test';
import { pieces, words } from '../src/shared/words';
import { written } from '../pipeline/words';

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

// The generator stores breakdown entry i for word i of written(tr); the UI maps a tapped word with words(tr). They must agree.
describe('the UI and the breakdown generator split sentences identically', () => {
  const samples = [
    "Leyla'nın kedisi nerede?", 'Leyla’nın ‘evi’ burası.', "'Tamam' dedi, 'gel.'",
    'Ben şimdi... Yani…', '...ve sonra', 'Evet - hayır -- olur mu?', '-Geliyor musun? -Hayır.', ' - ',
    'Saat 3. kattayım, 2.5 lira, 1980\'de.', '104. bölüm 7/24 açık', 'Güzel, değil mi?', 'Değil mi ama!',
    'e-posta at; "tamam" (olur) [gel]', 'Ne?! Çay,kahve…', '  İki   boşluk\tve\nsatır  ', '',
  ];
  for (const text of samples) it(JSON.stringify(text), () => expect(words(text)).toEqual(written(text)));
  it('covers the cases that matter', () => {
    expect(words("Leyla'nın kedisi nerede?")).toEqual(["Leyla'nın", 'kedisi', 'nerede']);
    expect(words('Leyla’nın ‘evi’ burası.')).toEqual(['Leyla’nın', 'evi', 'burası']);
    expect(words('Güzel, değil mi?')).toEqual(['Güzel', 'değil', 'mi']);
    expect(words("Saat 3. kattayım, 2.5 lira, 1980'de.")).toEqual(['Saat', '3', 'kattayım', '2.5', 'lira', "1980'de"]);
  });
});
