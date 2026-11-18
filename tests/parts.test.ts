import { describe, expect, it } from 'bun:test';
import { explain } from '../src/parts';

// Synthetic entries only, in the shapes the breakdown model writes.
const cut = (word: string, parts: string, base = '') => {
  const s = explain(word, parts, base).split;
  return s && [s.root, ...s.endings.map(e => e.text)].join(' + ');
};
const meanings = (word: string, parts: string) => explain(word, parts).split?.endings.map(e => e.meaning);

describe('splitting a word into its root and endings', () => {
  it('cuts one ending off the end of the word', () => {
    expect(explain('atın', '-ın command to several people or a polite command', 'atmak')).toEqual({
      split: { root: 'at', rootMeaning: '', endings: [{ text: 'ın', meaning: 'command to several people or a polite command' }] }, text: '', note: '',
    });
    expect(cut('Suya', '-ya to or into', 'su')).toBe('Su + ya');
    expect(cut('beni', '-i marks the direct object', 'ben')).toBe('ben + i');
  });
  it('cuts several endings in order and keeps each meaning', () => {
    expect(cut('arkadaşlarıyla', '-lar plural + -ı her + -yla with', 'arkadaş')).toBe('arkadaş + lar + ı + yla');
    expect(meanings('arkadaşlarıyla', '-lar plural + -ı her + -yla with')).toEqual(['plural', 'her', 'with']);
    expect(meanings('geldim', '-di: past; -m = I.')).toEqual(['past', 'I']);
    expect(meanings('evim', '-im means “my”')).toEqual(['my']);
  });
  it('gives a buffer letter the model left out to the ending after it', () => {
    expect(cut('arabayı', '-ı marks the direct object', 'araba')).toBe('araba + yı');
    expect(cut('evine', '-i his + -e to', 'ev')).toBe('ev + i + ne');
    expect(cut('odası', '-ı its', 'oda')).toBe('oda + sı');
    // Without a root or dictionary form to compare, the letter stays with the root: still the whole word.
    expect(cut('arabayı', '-ı marks the direct object')).toBe('arabay + ı');
  });
  it('places a buffer letter the model named, as -y-, or in words', () => {
    expect(cut('Okumayın', '-ma not + -y- links vowels + -ın command', 'okumak')).toBe('Oku + ma + y + ın');
    expect(cut('sıraya', 'linking y + -a to or into', 'sıra')).toBe('sıra + y + a');
  });
  it('keeps an apostrophe with the name before it', () => {
    expect(cut("Leyla'nın", '-nın of', 'Leyla')).toBe("Leyla' + nın");
    expect(cut('Leyla’ya', '-ya to', 'Leyla')).toBe('Leyla’ + ya');
    expect(cut("Leyla'yı", '-ı marks the direct object', 'Leyla')).toBe("Leyla' + yı");
  });
  it('uses a root piece for the root and its meaning', () => {
    expect(explain('çıktı', 'çık- go out + -tı past; dışarı çıktı = she went out', 'çıkmak')).toEqual({
      split: { root: 'çık', rootMeaning: 'go out', endings: [{ text: 'tı', meaning: 'past' }] }, text: '', note: 'dışarı çıktı = she went out',
    });
    expect(cut('Benim', 'ben I + -im belonging to', 'ben')).toBe('Ben + im');
  });
  it('is case-insensitive the Turkish way and follows softened consonants', () => {
    expect(cut('IŞIĞI', 'ışık light + -ı marks the object', 'ışık')).toBe('IŞIĞ + I');
    expect(cut('İSTİYOR', 'iste- want + -iyor present', 'istemek')).toBe('İST + İYOR');
    expect(cut('yapacağım', '-acak future + -ım I', 'yapmak')).toBe('yap + acağ + ım');
    expect(cut('gidin', 'git- go + -in command', 'gitmek')).toBe('gid + in');
  });
  it('puts an idiom note after ";" or a sentence end on its own line', () => {
    expect(explain('oldum', '-du past + -m I; âşık olmak = fall in love', 'olmak')).toMatchObject({ split: { root: 'ol' }, note: 'âşık olmak = fall in love' });
    expect(explain('bayramlar', 'bayram holiday + -lar plural. İyi bayramlar means “Happy holidays!”')).toMatchObject({ split: { root: 'bayram', rootMeaning: 'holiday' }, note: 'İyi bayramlar means “Happy holidays!”' });
  });
  it('falls back to the text when the pieces do not rebuild the word', () => {
    // The ending is not at the end of the word.
    expect(explain('Bana', 'ben changes to ban- before -a to', 'ben')).toEqual({ split: null, text: 'ben changes to ban- before -a to', note: '' });
    // The ending named is not in the word at all.
    expect(explain('kitaplar', '-ler plural', 'kitap').split).toBeNull();
    // The root named is not the start of the word.
    expect(explain('gitti', 'gel- come + -ti past', 'gitmek').split).toBeNull();
    // A piece that is neither a root nor an ending, and a gap between two endings that is not a buffer letter.
    expect(explain('oynuyor', 'oyna- play loses its final a before -uyor present').split).toBeNull();
    expect(explain('gelebilirim', '-e can + -im I').split).toBeNull();
    expect(explain('gitti', '-ti past; no separate ending for he')).toMatchObject({ split: { root: 'git' }, note: 'no separate ending for he' });
  });
  it('shows a remark that names no ending as text, and nothing for empty parts', () => {
    expect(explain('bak', 'Command to one person; no ending', 'bakmak')).toEqual({ split: null, text: 'Command to one person', note: 'no ending' });
    expect(explain('var', 'Ne var? = What is it?', 'var')).toEqual({ split: null, text: 'Ne var? = What is it?', note: '' });
    expect(explain('ev', '', 'ev')).toEqual({ split: null, text: '', note: '' });
    expect(explain('ev', '   ')).toEqual({ split: null, text: '', note: '' });
  });
  it('always rebuilds the written word exactly when it gives a split', () => {
    for (const [w, p, b] of [['Suya', '-ya to', 'su'], ["Leyla'nın", '-nın of', 'Leyla'], ['Okumayın', '-ma not + -y- links + -ın command', 'okumak'], ['IŞIĞI', '-ı object', 'ışık']]) {
      const s = explain(w, p, b).split!;
      expect(s.root + s.endings.map(e => e.text).join('')).toBe(w);
    }
  });
});
