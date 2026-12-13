import { describe, expect, it } from 'bun:test';
import { outbox, type Answer } from '../src/client/outbox';

// A localStorage stand-in shared by two "tabs".
function storage(failing = false) {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { if (failing) throw new Error('QuotaExceededError'); m.set(k, v); },
    removeItem: (k: string) => { m.delete(k); },
  };
}
const a = (id: number, seen = 0, result: Answer['result'] = 'known'): Answer => ({ id, result, seen });

describe('outbox', () => {
  it('keeps one tab\'s unsent answer when another tab adds and acknowledges its own', () => {
    const shared = storage(), tabA = outbox(shared), tabB = outbox(shared);
    expect(tabA.add(a(1))).toBe(true);     // A answers; its save is failing and waits to retry
    expect(tabB.add(a(2))).toBe(true);     // B answers another card
    tabB.remove(a(2));                     // B's save is acknowledged
    expect(tabA.all()).toEqual([a(1)]);    // A's answer is still stored
    expect(tabB.add(a(3, 1700, 'again'))).toBe(true);
    tabA.remove(a(1));                     // A's retry is acknowledged
    expect(tabB.all()).toEqual([a(3, 1700, 'again')]);
    // A new tab finds the answer a closed tab left behind.
    expect(outbox(shared).all()).toEqual([a(3, 1700, 'again')]);
  });
  it('keeps answers to the same card against different review versions apart', () => {
    const box = outbox(storage());
    box.add(a(1, 0, 'again')); box.add(a(1, 1700));
    box.remove(a(1, 0, 'again'));
    expect(box.all()).toEqual([a(1, 1700)]);
  });
  it('reports an answer it could not persist, and ignores other and malformed entries', () => {
    expect(outbox(storage(true)).add(a(1))).toBe(false);
    const s = storage(), box = outbox(s);
    s.setItem('cumle.filters', '{"levels":["A1"]}');
    s.setItem('cumle.answer.8.0', JSON.stringify(a(7)));
    s.setItem('cumle.answer.6.0', JSON.stringify({ id: 6, seen: 0, result: 'maybe' }));
    box.add(a(5));
    expect(box.all()).toEqual([a(5)]);
    s.setItem('cumle.answer.9.0', '{not json');
    expect(box.all()).toEqual([a(5)]);
  });
});
