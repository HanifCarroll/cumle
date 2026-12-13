import { describe, expect, it } from 'bun:test';
import { detectGrammarTags, GRAMMAR_TAG_IDS, isGrammarTag, type BreakdownEntry, type GrammarTagId } from '../src/shared/grammar';
import { LESSONS } from '../src/shared/lessons';

describe('detectGrammarTags', () => {
  it('detects all 16 canonical grammar tags on matching sentences', () => {
    const cases: [string, BreakdownEntry[], GrammarTagId][] = [
      ['Parayı alayım.', [{ w: 'Parayı', base: 'para', meaning: 'the money', parts: '-yı marks the object' }, { w: 'alayım', base: 'almak', meaning: 'let me take', parts: '-ayım let me' }], 'object-i'],
      ['Eve gidiyorum.', [{ w: 'Eve', base: 'ev', meaning: 'to home', parts: '-e to' }, { w: 'gidiyorum', base: 'gitmek', meaning: 'I am going', parts: '-iyor now + -um I' }], 'to-e'],
      ['Evde bekliyorum.', [{ w: 'Evde', base: 'ev', meaning: 'at home', parts: '-de at' }, { w: 'bekliyorum', base: 'beklemek', meaning: 'I am waiting', parts: '-iyor now + -um I' }], 'in-de'],
      ['Evden çıktım.', [{ w: 'Evden', base: 'ev', meaning: 'from home', parts: '-den from' }, { w: 'çıktım', base: 'çıkmak', meaning: 'I left', parts: '-tı past + -m I' }], 'from-den'],
      ['Hadi gidelim.', [{ w: 'Hadi', base: 'hadi', meaning: 'come on', parts: '' }, { w: 'gidelim', base: 'gitmek', meaning: "let's go", parts: "-elim let's" }], 'let-me-eyim'],
      ['Buraya oturabilir miyim?', [{ w: 'Buraya', base: 'bura', meaning: 'to here', parts: '-ya to' }, { w: 'oturabilir', base: 'oturmak', meaning: 'can sit', parts: '-abil can + -ir general' }, { w: 'miyim', base: 'mi', meaning: 'question', parts: '' }], 'can-ebil'],
      ['Kulübe bulamadık.', [{ w: 'Kulübe', base: 'kulübe', meaning: 'shack', parts: '' }, { w: 'bulamadık', base: 'bulmak', meaning: "we couldn't find", parts: "-ama couldn't + -dı past + -k we" }], 'cant-eme'],
      ['Bir şey söylemem lazım.', [{ w: 'Bir', base: 'bir', meaning: 'a', parts: '' }, { w: 'şey', base: 'şey', meaning: 'thing', parts: '' }, { w: 'söylemem', base: 'söylemek', meaning: 'my saying', parts: '-me noun + -m my' }, { w: 'lazım', base: 'lazım', meaning: 'necessary', parts: '' }], 'have-to-lazim'],
      ['Anahtarı unutmuşum.', [{ w: 'Anahtarı', base: 'anahtar', meaning: 'the key', parts: '-ı marks the object' }, { w: 'unutmuşum', base: 'unutmak', meaning: 'turns out I forgot', parts: '-muş reported past + -um I' }], 'reported-mis'],
      ['Anladığım kadarıyla doğru.', [{ w: 'Anladığım', base: 'anlamak', meaning: 'what I understand', parts: 'anla- understand + -dık makes a noun-like form + -ım my' }, { w: 'kadarıyla', base: 'kadar', meaning: 'as far as', parts: '' }, { w: 'doğru', base: 'doğru', meaning: 'true', parts: '' }], 'clause-dik'],
      ['Bunu bilen var mı?', [{ w: 'Bunu', base: 'bu', meaning: 'this', parts: '-nu marks the object' }, { w: 'bilen', base: 'bilmek', meaning: 'one who knows', parts: '-en means the one who does it' }, { w: 'var', base: 'var', meaning: 'exists', parts: '' }, { w: 'mı', base: 'mi', meaning: 'question', parts: '' }], 'participle-en'],
      ['Gelince haber ver.', [{ w: 'Gelince', base: 'gelmek', meaning: 'when you come', parts: '-ince when' }, { w: 'haber', base: 'haber', meaning: 'news', parts: '' }, { w: 'ver', base: 'vermek', meaning: 'give', parts: '' }], 'when-ince'],
      ['Eve yürürken gördüm.', [{ w: 'Eve', base: 'ev', meaning: 'home', parts: '-e to' }, { w: 'yürürken', base: 'yürümek', meaning: 'while walking', parts: '-ür general + -ken while' }, { w: 'gördüm', base: 'görmek', meaning: 'I saw', parts: '-dü past + -m I' }], 'while-ken'],
      ['Markete gidip aldım.', [{ w: 'Markete', base: 'market', meaning: 'to the store', parts: '-e to' }, { w: 'gidip', base: 'gitmek', meaning: 'go and', parts: '-ip links this action to the next' }, { w: 'aldım', base: 'almak', meaning: 'I bought', parts: '-dı past + -m I' }], 'and-then-ip'],
      ['Seni görmek için geldim.', [{ w: 'Seni', base: 'sen', meaning: 'you', parts: '-i marks the object' }, { w: 'görmek', base: 'görmek', meaning: 'to see', parts: '-mek infinitive' }, { w: 'için', base: 'için', meaning: 'for', parts: '' }, { w: 'geldim', base: 'gelmek', meaning: 'I came', parts: '-di past + -m I' }], 'purpose-mek-icin'],
      ['İstiyorsan gidelim.', [{ w: 'İstiyorsan', base: 'istemek', meaning: 'if you want', parts: '-iyor ongoing + -sa if + -n you' }, { w: 'gidelim', base: 'gitmek', meaning: "let's go", parts: "-elim let's" }], 'if-se'],
    ];
    for (const [tr, bd, expected] of cases) {
      expect(detectGrammarTags(tr, bd)).toContain(expected);
    }
  });

  it('handles apostrophes in breakdown glosses and dative for', () => {
    expect(detectGrammarTags('Terlikle de şarkı isteği çalamıyorum ki ben ya.', [
      { w: 'Terlikle', base: 'terlik', meaning: 'by slipper', parts: '-le with' },
      { w: 'çalamıyorum', base: 'çalmak', meaning: "I can't play", parts: "-a- + negative -ma- means 'can't'; -yor happening now + -um I" },
    ])).toContain('cant-eme');

    expect(detectGrammarTags('Sen önce git, kendine iş bul!', [
      { w: 'Sen', base: 'sen', meaning: 'you', parts: '' },
      { w: 'kendine', base: 'kendi', meaning: 'for yourself', parts: '-n your own self + -e for' },
      { w: 'bul', base: 'bulmak', meaning: 'find', parts: '' },
    ])).toContain('to-e');

    expect(detectGrammarTags('Hadi başlayalım.', [
      { w: 'Hadi', base: 'hadi', meaning: 'come on', parts: '' },
      { w: 'başlayalım', base: 'başlamak', meaning: "let's start", parts: "means let's start" },
    ])).toContain('let-me-eyim');
  });

  it('detects core beginner tenses, negative verbs, and yes/no questions', () => {
    expect(detectGrammarTags('Olmaz olmaz, bunu yapmaz, yapamaz.', [
      { w: 'Olmaz', base: 'olmak', meaning: "no, that won't do", parts: '-maz negative general form' },
      { w: 'olmaz', base: 'olmak', meaning: "no, that won't do", parts: '-maz negative general form' },
      { w: 'bunu', base: 'bu', meaning: 'this', parts: '-nu marks the object' },
      { w: 'yapmaz', base: 'yapmak', meaning: "he won't do it", parts: '-maz negative general present' },
      { w: 'yapamaz', base: 'yapmak', meaning: "he can't do it", parts: '-amaz cannot do, in the general present' },
    ])).toEqual(['not-me', 'object-i', 'cant-eme']);

    // Plain "can't" alone must not trigger plain negative not-me.
    expect(detectGrammarTags('Yapamam.', [
      { w: 'Yapamam', base: 'yapmak', meaning: "I can't do it", parts: '-ama cannot + -m I' },
    ])).toEqual(['cant-eme']);

    expect(detectGrammarTags('Kızı getirebiliyor musun, getiremiyor musun?', [
      { w: 'Kızı', base: 'kız', meaning: 'the girl', parts: '-ı marks the object' },
      { w: 'getirebiliyor', base: 'getirmek', meaning: 'can bring', parts: '-ebil can + -iyor now' },
      { w: 'musun', base: 'mi', meaning: 'question', parts: '-sun you' },
      { w: 'getiremiyor', base: 'getirmek', meaning: "can't bring", parts: '-emi cannot + -yor now' },
      { w: 'musun', base: 'mi', meaning: 'question', parts: '-sun you' },
    ])).toEqual(['present-iyor', 'question-mi', 'object-i', 'can-ebil', 'cant-eme']);

    expect(detectGrammarTags('Yarın geleceğim.', [
      { w: 'Yarın', base: 'yarın', meaning: 'tomorrow', parts: '' },
      { w: 'geleceğim', base: 'gelmek', meaning: 'I will come', parts: '-ecek future + -im I' },
    ])).toEqual(['future-ecek']);
  });

  it('rejects common look-alikes', () => {
    // Possessive -i ("her friend") is not object-i
    expect(detectGrammarTags('Arkadaşı geldi.', [
      { w: 'Arkadaşı', base: 'arkadaş', meaning: 'his friend', parts: '-ı his' },
      { w: 'geldi', base: 'gelmek', meaning: 'came', parts: '-di past' },
    ])).toEqual(['past-di']);

    // Plain negative -me ("I am not going") is not cant-eme
    expect(detectGrammarTags('Gitmiyorum.', [
      { w: 'Gitmiyorum', base: 'gitmek', meaning: 'I am not going', parts: '-mi not + -yor now + -um I' },
    ])).toEqual(['not-me', 'present-iyor']);

    // Standalone particle "de" ("too") is not locative in-de
    expect(detectGrammarTags('Ben de geldim.', [
      { w: 'Ben', base: 'ben', meaning: 'I', parts: '' },
      { w: 'de', base: 'de', meaning: 'too', parts: '' },
      { w: 'geldim', base: 'gelmek', meaning: 'I came', parts: '-di past + -m I' },
    ])).toEqual(['past-di']);

    // Plain 1pl past "geldik" (-di + -k) is not clause-dik
    expect(detectGrammarTags('Biz geldik.', [
      { w: 'Biz', base: 'biz', meaning: 'we', parts: '' },
      { w: 'geldik', base: 'gelmek', meaning: 'we came', parts: '-di past + -k we' },
    ])).toEqual(['past-di']);

    // Standalone gitmem without lazım/gerek is not have-to-lazim
    expect(detectGrammarTags('Bir yere gitmem.', [
      { w: 'Bir', base: 'bir', meaning: 'a', parts: '' },
      { w: 'yere', base: 'yer', meaning: 'to a place', parts: '-e to' },
      { w: 'gitmem', base: 'gitmek', meaning: "I won't go", parts: '-me not + -m I' },
    ])).toEqual(['not-me', 'to-e']);

    // Fixed discourse words neyse / yoksa are not if-se, erken is not while-ken
    expect(detectGrammarTags('Neyse, erken geldik.', [
      { w: 'Neyse', base: 'neyse', meaning: 'anyway', parts: '' },
      { w: 'erken', base: 'erken', meaning: 'early', parts: '' },
      { w: 'geldik', base: 'gelmek', meaning: 'we came', parts: '-di past + -k we' },
    ])).toEqual(['past-di']);
  });

  it('validates tag IDs and ships a complete lesson for every tag', () => {
    expect(isGrammarTag('have-to-lazim')).toBe(true);
    expect(isGrammarTag('unknown-tag')).toBe(false);
    for (const id of GRAMMAR_TAG_IDS) {
      const lesson = LESSONS[id];
      expect(lesson).toBeDefined();
      expect(lesson.tag).toBe(id);
      expect(lesson.title.length).toBeGreaterThan(5);
      expect(lesson.rule.length).toBeGreaterThanOrEqual(1);
      expect(lesson.examples.length).toBeGreaterThanOrEqual(3);
    }
  });
});
