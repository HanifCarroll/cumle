import { describe, expect, it } from 'bun:test';
import { parseResult } from '../pipeline/llm';

// Synthetic rows only.
const row = (n: number) => `{"n":${n},"level":"A1","type":"statement","literal":"word-${n}","colloquial":"Line ${n}."}`;
const items = [1, 2, 3].map(n => ({ n, id: 100 + n, tr: `cümle ${n}` }));

describe('parseResult', () => {
  it('repairs a row whose opening brace and quote the model dropped', () => {
    const text = `[\n  ${row(1)},\n  ${row(2).slice(2)},\n  ${row(3)}\n]`;
    expect(text).toContain('\n  n":2,');
    expect(parseResult(text, items).map(r => r.id)).toEqual([101, 102, 103]);
  });

  it('keeps a very long gloss, such as a whole song lyric (no length cap)', () => {
    const long = 'word-'.repeat(300);
    const text = JSON.stringify([{ n: 1, level: 'C1', type: 'statement', literal: long, colloquial: long }]);
    expect(parseResult(text, items.slice(0, 1)).map(r => r.literal.length)).toEqual([long.length]);
  });

  it('leaves well-formed output and text values containing n": unchanged', () => {
    const odd = '{"n":3,"level":"A1","type":"statement","literal":"say n\\": here","colloquial":"Line 3."}';
    const text = `[${row(1)},${row(2)},${odd}]`;
    expect(parseResult(text, items).map(r => r.literal)).toEqual(['word-1', 'word-2', 'say n": here']);
  });
});
