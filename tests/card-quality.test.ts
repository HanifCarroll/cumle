import { describe, expect, it } from 'bun:test';
import { isLowQualityCard, lowQualityReason } from '../src/card-quality';

describe('lowQualityReason / isLowQualityCard', () => {
  it('flags the screenshot noise cards and all low-quality patterns', () => {
    // All 3 screenshot cards
    expect(lowQualityReason('Ben ya...', 'fragment', 'I, uh...')).toBe('trailing_ellipsis');
    expect(lowQualityReason('Ya, ya.', 'interjection', 'Yeah, yeah.')).toBe('repeated_single_word');
    expect(lowQualityReason('Bir, bir.', 'fragment', 'One–one.')).toBe('repeated_single_word');

    // Other junk patterns
    expect(lowQualityReason('Benim.', 'fragment', 'Me.', [{ w: 'Benim', base: 'ben', meaning: 'me' }])).toBe('bare_1w_pronoun');
    expect(lowQualityReason('Bende bende!', 'exclamation', "I've got it!")).toBe('repeated_single_word');
    expect(lowQualityReason('Be-be...', 'fragment', 'I-I...')).toBe('trailing_ellipsis');
    expect(lowQualityReason('Be-be.', 'fragment', 'I-I.')).toBe('stutter_hyphen');
    expect(lowQualityReason('İskender.', 'interjection', 'İskender.')).toBe('filler_or_name_only');
    expect(lowQualityReason('Oh, oh, oh tamam.', 'interjection', 'Oh, good, okay.')).toBe('filler_or_name_only');
    expect(lowQualityReason('Abi ben seni dinliyordum da--', 'fragment', 'Bro I was listening to you--')).toBe('interrupted_dash');
    expect(lowQualityReason('Bir, iki, üç!', 'fragment', 'One, two, three!')).toBe('numbers_only');
    expect(lowQualityReason('Nedir ya, nedir ya?', 'question', 'What is it?')).toBe('repeated_single_word');
    expect(lowQualityReason('Ne mı ya?', 'question', 'What do you mean what?')).toBe('pronoun_filler_only');
    expect(lowQualityReason('Ben ya, ben!', 'exclamation', "It's me!")).toBe('pronoun_filler_only');
    expect(lowQualityReason('Hadi ya.', 'interjection', 'Come on.')).toBe('filler_or_name_only');
    expect(lowQualityReason('Ha, dışarı.', 'fragment', 'Oh, outside.')).toBe('filler_heavy_frag_interj');
    expect(isLowQualityCard('Tatlı.', 'fragment', 'Dessert.')).toBe(true);
  });

  it('preserves real, useful short Turkish sentences and greetings', () => {
    const keep: [string, string, string][] = [
      ['Olmaz olmaz, bunu yapmaz, yapamaz.', 'statement', "No, no. He won't do this. He can't."],
      ['Üç ay.', 'fragment', 'Three months.'],
      ['Bu kravat.', 'statement', 'This is a tie.'],
      ['Çay mı?', 'question', 'Tea?'],
      ['Ne oluyor bana?', 'question', "What's happening to me?"],
      ['Bana mı?', 'question', 'Me?'],
      ['Benimle misiniz?', 'question', 'Are you with me?'],
      ['Hoş bulduk.', 'statement', 'Thank you for having us.'],
      ['Merhaba.', 'interjection', 'Hello.'],
      ['Aldım.', 'statement', 'I already bought some.'],
      ['Ben sana, sen bana.', 'fragment', 'I help you, you help me.'],
    ];
    for (const [tr, type, en] of keep) {
      expect(lowQualityReason(tr, type, en)).toBeNull();
    }
  });
});
