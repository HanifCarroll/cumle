import { describe, expect, it } from 'bun:test';
import { xraySentence } from '../src/shared/xray';

describe('xraySentence', () => {
  it('splits roots and endings while preserving Turkish orthography and apostrophes', () => {
    const toks = xraySentence("İstanbul'da gidemem.", [
      { w: "İstanbul'da", base: 'İstanbul', meaning: 'in Istanbul', parts: "-da (in)" },
      { w: 'gidemem', base: 'gitmek', meaning: "I can't go", parts: 'git- go + -eme (cant) + -m (I)' },
    ], 'cant-eme');
    expect(toks[0].root).toBe("İstanbul'");
    expect(toks[0].endingsText).toBe('da');
    expect(toks[0].isTarget).toBe(false);
    expect(toks[1].root).toBe('gid');
    expect(toks[1].endingsText).toBe('emem');
    expect(toks[1].isTarget).toBe(true);
  });

  it('falls back cleanly without breakdown', () => {
    const toks = xraySentence('Merhaba!', null);
    expect(toks[0].root).toBe('Merhaba');
    expect(toks[0].endingsText).toBe('');
  });
});
