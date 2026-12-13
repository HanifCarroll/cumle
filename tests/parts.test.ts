import { describe, expect, it } from 'bun:test';
import { explain } from '../src/shared/parts';

// Synthetic entries only, in the shapes the breakdown model writes.
const cut = (word: string, parts: string, base = '') => {
  const s = explain(word, parts, base).split;
  return s && [s.root, ...s.endings.map(e => e.text)].join(' + ');
};
const meanings = (word: string, parts: string, base: string) => explain(word, parts, base).split?.endings.map(e => e.meaning);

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
    expect(meanings('arkadaşlarıyla', '-lar plural + -ı her + -yla with', 'arkadaş')).toEqual(['plural', 'her', 'with']);
    expect(meanings('geldim', '-di: past; -m = I.', 'gelmek')).toEqual(['past', 'I']);
    expect(meanings('evim', '-im means “my”', 'ev')).toEqual(['my']);
  });
  it('gives a buffer letter the model left out to the ending after it', () => {
    expect(cut('arabayı', '-ı marks the direct object', 'araba')).toBe('araba + yı');
    expect(cut('evine', '-i his + -e to', 'ev')).toBe('ev + i + ne');
    expect(cut('odası', '-ı its', 'oda')).toBe('oda + sı');
    // A noun whose dictionary form ends in -mek is not cut like a verb.
    expect(cut('yemeğim', '-im my', 'yemek')).toBe('yemeğ + im');
    // yemeye is ye + me + ye; a note that names only -ye leaves "yeme", which is not the stem, so there is no split.
    expect(cut('yemeye', '-ye to', 'yemek')).toBeNull();
    expect(cut('yemeye', '-me turns the verb into a noun + -ye to', 'yemek')).toBe('ye + me + ye');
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
    expect(cut('İSTİYOR', 'iste- want + -iyor present', 'istemek')).toBe('İSTİ + YOR');
    expect(cut('yapacağım', '-acak future + -ım I', 'yapmak')).toBe('yap + acağ + ım');
    expect(cut('gidin', 'git- go + -in command', 'gitmek')).toBe('gid + in');
  });
  it('puts an idiom note after ";" or a sentence end on its own line', () => {
    expect(explain('oldum', '-du past + -m I; âşık olmak = fall in love', 'olmak')).toMatchObject({ split: { root: 'ol' }, note: 'âşık olmak = fall in love' });
    expect(explain('bayramlar', 'bayram holiday + -lar plural. İyi bayramlar means “Happy holidays!”', 'bayram')).toMatchObject({ split: { root: 'bayram', rootMeaning: 'holiday' }, note: 'İyi bayramlar means “Happy holidays!”' });
  });
  it('falls back to the text when the pieces do not rebuild the word', () => {
    // The ending is not at the end of the word.
    expect(explain('Bana', 'ben changes to ban- before -a to', 'ben')).toEqual({ split: null, text: 'ben changes to ban- before -a to', note: '' });
    // The ending named is not in the word at all.
    expect(explain('kitaplar', '-ler plural', 'kitap').split).toBeNull();
    // The root named is not the start of the word.
    expect(explain('gitti', 'gel- come + -ti past', 'gitmek').split).toBeNull();
    // A piece that is neither a root nor an ending, and a gap between two endings that is not a buffer letter.
    expect(explain('oynuyor', 'oyna- play loses its final a before -uyor present', 'oynamak').split).toBeNull();
    expect(explain('gelebilirim', '-e can + -im I', 'gelmek').split).toBeNull();
    expect(explain('gitti', '-ti past; no separate ending for he', 'gitmek')).toMatchObject({ split: { root: 'git' }, note: 'no separate ending for he' });
  });
  // Regressions from review: a cut can rebuild the spelling and still put the boundary in the wrong place.
  it('never accepts a leftover root that is not the dictionary form', () => {
    // Was "Bunda + n": the linking n is the one after bu, and -dan is the ending it leads to.
    expect(explain('Bundan', '-n- links to -dan, meaning from', 'bu')).toEqual({
      split: { root: 'Bu', rootMeaning: '', endings: [{ text: 'n', meaning: 'linking sound' }, { text: 'dan', meaning: 'from' }] }, text: '', note: '',
    });
    // Was "Şe + y + e": that y belongs to şey, so the note's claim can't be placed and it is shown as written.
    expect(explain('Şeye', '-y- linking sound + -e to', 'şey')).toEqual({ split: null, text: '-y- linking sound + -e to', note: '' });
    // The same word cuts correctly when the note only names the real ending.
    expect(cut('Şeye', '-e to', 'şey')).toBe('Şey + e');
    // An ending found at the end of the word, with a leftover that is not the dictionary form.
    expect(explain('kitabında', '-da in', 'kitap').split).toBeNull();
    expect(explain('evlerinde', '-de at', 'ev').split).toBeNull();
    // Nothing to compare the root with: no split.
    expect(explain('arabayı', '-ı marks the direct object').split).toBeNull();
    expect(explain("12'de", '-de at', 'on iki').split).toBeNull();
  });
  it('cuts bunu and onu style notes at the pronoun, however the note is worded', () => {
    expect(cut('onu', '-nu marks that as the object', 'o')).toBe('o + nu');
    expect(cut('onu', '-u marks the object', 'o')).toBe('o + nu');
    expect(cut('Bunu', '-n- links + -u marks the object', 'bu')).toBe('Bu + n + u');
    expect(cut('bunu', 'linking n + -u marks the object', 'bu')).toBe('bu + n + u');
    expect(explain('onu', '-n- links o to -u, which marks the direct object.', 'o').split).toEqual(
      { root: 'o', rootMeaning: '', endings: [{ text: 'n', meaning: 'linking sound' }, { text: 'u', meaning: 'marks the direct object' }] });
    expect(explain('Bunlar', '-n- before -lar, which makes it plural', 'bu').split?.endings).toEqual([{ text: 'n', meaning: 'linking sound' }, { text: 'lar', meaning: 'makes it plural' }]);
    expect(cut('şunu', '-u marks the object; -n- links it to şu', 'şu')).toBeNull();
    // An ending that mentions another ending is only taken apart when it is a linking letter.
    expect(explain('gelemiyor', '-e signals ability with -mi not + -yor present', 'gelmek').split).toBeNull();
    expect(explain('bana', 'ben changes to ban- before -a to', 'ben').split).toBeNull();
  });
  // Regression from review: tanıyorum was "tan + ıyor + um", taking the stem's own vowel into the ending.
  it('keeps a vowel-final stem whole before -yor and shows the ending as yor', () => {
    expect(explain('tanıyorum', '-ıyor = ongoing present + -um = I', 'tanımak').split).toEqual(
      { root: 'tanı', rootMeaning: '', endings: [{ text: 'yor', meaning: 'ongoing present' }, { text: 'um', meaning: 'I' }] });
    expect(cut('okuyor', '-uyor present', 'okumak')).toBe('oku + yor');
    // The stem's a or e narrows before -yor; the root shows it as the word writes it.
    expect(cut('anlıyorum', '-ıyor present + -um I', 'anlamak')).toBe('anlı + yor + um');
    expect(cut('bekliyor', '-iyor present', 'beklemek')).toBe('bekli + yor');
    expect(cut('söylüyor', 'söyle- tell + -üyor present', 'söylemek')).toBe('söylü + yor');
    expect(cut('istiyor', '-yor present', 'istemek')).toBe('isti + yor');
    expect(cut('arıyorsun', '-ıyor happening now + -sun you', 'aramak')).toBe('arı + yor + sun');
    expect(cut('diyorum', '-iyor present + -um I', 'demek')).toBe('di + yor + um');
    // The note names the root without its vowel: still the vowel-final stem, with the note's meaning for the root.
    expect(explain('istiyorlar', 'ist- want (from iste-) + -iyor ongoing action + -lar they', 'istemek').split).toEqual(
      { root: 'isti', rootMeaning: 'want (from iste-)', endings: [{ text: 'yor', meaning: 'ongoing action' }, { text: 'lar', meaning: 'they' }] });
    expect(cut('diyor', 'd- say + -iyor ongoing now', 'demek')).toBe('di + yor');
  });
  it('keeps the ending\'s vowel after a consonant-final stem, and treats a vowel-final ending like a stem', () => {
    expect(cut('geliyor', '-iyor present', 'gelmek')).toBe('gel + iyor');
    expect(cut('bakıyoruz', 'bak- look + -ıyor ongoing present + -uz we', 'bakmak')).toBe('bak + ıyor + uz');
    expect(cut('bilmiyorum', 'bil- know + -me not + -iyor present + -um I', 'bilmek')).toBe('bil + mi + yor + um');
    expect(cut('bilmiyorum', '-mi not + -yor present + -um I', 'bilmek')).toBe('bil + mi + yor + um');
    expect(cut('yapamıyor', '-ama cannot + -ıyor ongoing', 'yapmak')).toBe('yap + amı + yor');
    // The note's own cut is kept when it writes the negative as -m-.
    expect(cut('bilmiyorum', '-m- not + -iyor present + -um I', 'bilmek')).toBe('bil + m + iyor + um');
  });
  it('lets a vowel narrow only before -yor, and never drops one', () => {
    expect(cut('istiyor', '-r general present', 'istemek')).toBeNull();
    expect(cut('odun', '-un your', 'oda')).toBeNull();
    expect(cut('arabım', '-m my', 'araba')).toBeNull();
    expect(cut('oynuyor', '-yor present', 'oynamak')).toBe('oynu + yor');
    // Neither alignment fits: the note is shown as text.
    expect(explain('geliyor', '-uyor present', 'gelmek')).toEqual({ split: null, text: '-uyor present', note: '' });
    expect(explain('geliyor', '-yor present', 'gelmek').split).toBeNull();
    expect(explain('tanıyorum', '-iyor present + -um I', 'tanımak').split?.root).toBe('tanı');
  });
  it('shows a remark that names no ending as text, and nothing for empty parts', () => {
    expect(explain('bak', 'Command to one person; no ending', 'bakmak')).toEqual({ split: null, text: 'Command to one person', note: 'no ending' });
    expect(explain('var', 'Ne var? = What is it?', 'var')).toEqual({ split: null, text: 'Ne var? = What is it?', note: '' });
    expect(explain('ev', '', 'ev')).toEqual({ split: null, text: '', note: '' });
    expect(explain('ev', '   ')).toEqual({ split: null, text: '', note: '' });
  });
  it('always rebuilds the written word exactly when it gives a split', () => {
    for (const [w, p, b] of [['Suya', '-ya to', 'su'], ["Leyla'nın", '-nın of', 'Leyla'], ['Okumayın', '-ma not + -y- links + -ın command', 'okumak'], ['IŞIĞI', '-ı object', 'ışık'], ['Bundan', '-n- links to -dan, meaning from', 'bu']]) {
      const s = explain(w, p, b).split!;
      expect(s.root + s.endings.map(e => e.text).join('')).toBe(w);
    }
  });
});
