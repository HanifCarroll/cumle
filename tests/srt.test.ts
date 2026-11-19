import { describe, expect, it } from 'bun:test';
import { cleanTr, parseSrt, sentences, sentenceKey, sentenceId, wordCount } from '../pipeline/srt';

// Synthetic subtitles only; never commit real episode text.
const srt = (...cues: [string, string, string][]) =>
  cues.map(([a, b, text], i) => `${i + 1}\n00:${a},000 --> 00:${b},000\n${text}\n`).join('\n');
const texts = (src: string) => sentences(parseSrt(src)).map(s => s.text);

describe('sentence splitter', () => {
  it('merges a sentence across cues and keeps first start and last end', () => {
    const out = sentences(parseSrt(srt(['00:01', '00:03', 'Bugün okula'], ['00:03', '00:05', 'gidiyorum.'])));
    expect(out).toEqual([{ text: 'Bugün okula gidiyorum.', startMs: 1000, endMs: 5000 }]);
  });
  it('splits a cue holding several sentences', () => {
    expect(texts(srt(['00:01', '00:04', 'Merhaba. Nasılsın?\nİyiyim!']))).toEqual(['Merhaba.', 'Nasılsın?', 'İyiyim!']);
  });
  it('drops non-speech cues, tags, and speaker labels', () => {
    const src = srt(['00:01', '00:02', '[Müzik - Jenerik]'], ['00:03', '00:04', '<i>[Ali] Kapı açık.</i>'], ['00:05', '00:06', '{\\an8}Gel.']);
    expect(texts(src)).toEqual(['Kapı açık.', 'Gel.']);
  });
  it('drops multi-line descriptions, song lyrics, and credits', () => {
    const src = srt(['00:01', '00:02', '[Müzik - Şarkıcı\n"Şarkı adı"]'], ['00:03', '00:04', '#La la la#'], ['00:05', '00:06', 'Tamam.'], ['00:07', '00:08', 'ALT YAZI: Biri']);
    expect(texts(src)).toEqual(['Tamam.']);
  });
  it('treats dashes as speaker turns', () => {
    expect(texts(srt(['00:01', '00:02', '-Geliyor musun\n-Hayır']))).toEqual(['Geliyor musun', 'Hayır']);
  });
  it('lets a dashed line finish the previous cue sentence', () => {
    const src = srt(['00:01', '00:03', 'Bunu kişisel algılamamak'], ['00:03', '00:04', '-gerekiyor.\n-Ha.']);
    expect(texts(src)).toEqual(['Bunu kişisel algılamamak gerekiyor.', 'Ha.']);
  });
  it('keeps hesitations inside a sentence but splits before a capital', () => {
    expect(texts(srt(['00:01', '00:03', 'Sekiz... sekize var mı? Ben ko... Ali geldi.']))).toEqual(['Sekiz... sekize var mı?', 'Ben ko...', 'Ali geldi.']);
  });
  it('ends an interrupted sentence when the next cue starts with a capital', () => {
    expect(texts(srt(['00:01', '00:02', 'Ben şimdi--'], ['00:02', '00:03', 'Dur!']))).toEqual(['Ben şimdi--', 'Dur!']);
  });
  it('closes an open sentence after a long gap, unless the next cue continues in lowercase soon', () => {
    expect(texts(srt(['00:01', '00:02', 'Bir şey'], ['00:10', '00:11', 'Başka']))).toEqual(['Bir şey', 'Başka']);
    expect(texts(srt(['00:01', '00:02', 'Bir şey'], ['00:05', '00:06', 'daha.']))).toEqual(['Bir şey daha.']);
  });
  it('does not split before a lowercase word after a period', () => {
    expect(texts(srt(['00:01', '00:02', 'Saat 3. kattayım.']))).toEqual(['Saat 3. kattayım.']);
  });
});

describe('dedupe key and id', () => {
  it('ignores case and punctuation with Turkish casing', () => {
    expect(sentenceKey('İyi, IŞIK!')).toBe('iyi ışık');
    expect(sentenceKey('Evet.')).toBe(sentenceKey('evet!'));
  });
  it('gives a stable safe-integer id', async () => {
    const id = await sentenceId('evet');
    expect(id).toBe(await sentenceId('evet'));
    expect(Number.isSafeInteger(id)).toBe(true);
    expect(id).not.toBe(await sentenceId('hayır'));
  });
  it('counts words', () => expect(wordCount("Ali'nin evi - büyük.")).toBe(3));
});

describe('display cleanup (cleanTr)', () => {
  const cases: [string, string][] = [
    ['Hadi come, come.Yeter artık.', 'Hadi come, come. Yeter artık.'],
    ['Bugün holiday.Tamam, yetti.', 'Bugün holiday. Tamam, yetti.'],
    ['Abi çok...Oo, oo, ooo.', 'Abi çok... Oo, oo, ooo.'],
    ['Ha üşü…Üşümez zaten.', 'Ha üşü… Üşümez zaten.'],
    ['Ya,ayıp!', 'Ya, ayıp!'],
    ['Ne?!Gel.', 'Ne?! Gel.'],
    ['E.K.', 'E. K.'],
    ['Yavuz] Abi çekilsene.', 'Abi çekilsene.'],
    ['Mecnun] Nasıl ya, sen de mi?', 'Nasıl ya, sen de mi?'],
    ['Kahkaha efekti] Allah kahretmesin ya.', 'Allah kahretmesin ya.'],
    ['(Mecnun) Yavaş.', 'Yavaş.'],
  ];
  for (const [from, to] of cases) it(from, () => expect(cleanTr(from)).toBe(to));
  it('leaves numbers, stutters, apostrophes, leading dots, and clean lines alone', () => {
    for (const t of ["Paranın 49,7'sini aldı.", '6+2 eder.', 'Saat 2.5 oldu.', 'Ne-ne-ne?', "Leyla'nın evi.", '...ve sonra gitti.', 'Bitti mi lan]?', 'Bugün hava çok güzel.'])
      expect(cleanTr(t)).toBe(t);
  });
  it('a space after punctuation never changes the key, so the id stays the same', async () => {
    for (const [from, to] of cases.slice(0, 7)) expect(await sentenceId(sentenceKey(to))).toBe(await sentenceId(sentenceKey(from)));
  });
});
