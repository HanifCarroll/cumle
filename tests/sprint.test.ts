import { describe, expect, it } from 'bun:test';
import { buildSprintQuestion } from '../src/shared/sprint';

describe('buildSprintQuestion', () => {
  it('builds cant-vs-not questions for cant-eme and plain negation', () => {
    const cantQ = buildSprintQuestion({
      id: 1,
      tr: 'Gidemem.',
      colloquial: "I can't go.",
      literal: 'go-cant-I.',
      occ: [[1, 1000, 2000]],
      breakdown: [{ w: 'Gidemem', base: 'gitmek', meaning: "I can't go", parts: 'git- go + -eme (cant) + -m (I)' }],
    }, 'cant-vs-not', 0);
    expect(cantQ).not.toBeNull();
    expect(cantQ!.choices[cantQ!.correctIndex]).toContain("Can't");

    const plainQ = buildSprintQuestion({
      id: 2,
      tr: 'Gitmem.',
      colloquial: "I won't go.",
      literal: 'go-not-I.',
      occ: [[1, 2000, 3000]],
      breakdown: [{ w: 'Gitmem', base: 'gitmek', meaning: "I won't go", parts: 'git- go + -me (not) + -m (I)' }],
    }, 'cant-vs-not', 1);
    expect(plainQ).not.toBeNull();
    expect(plainQ!.choices[plainQ!.correctIndex]).toContain('"not"');
  });

  it('builds case questions without picking another case present in the same sentence as distractor', () => {
    const q = buildSprintQuestion({
      id: 3,
      tr: 'Eve geldim.',
      colloquial: 'I came home.',
      literal: 'home-to came-I.',
      occ: [[1, 1000, 2000]],
      breakdown: [
        { w: 'Eve', base: 'ev', meaning: 'to home', parts: 'ev home + -e (to)' },
        { w: 'geldim', base: 'gelmek', meaning: 'I came', parts: 'gel- come + -di (past) + -m (I)' },
      ],
    }, 'cases', 0);
    expect(q).not.toBeNull();
    expect(q!.tag).toBe('to-e');
    expect(q!.targetWordIndex).toBe(0);
    expect(q!.choices[q!.correctIndex]).toContain('-e');
  });
});
