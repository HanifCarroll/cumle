import { describe, expect, it } from 'bun:test';
import { planBatches, parseChatgptUsage, type Sentence } from '../pipeline/plan';

// Synthetic sentences only.
const s = (id: number, ep: number, at: number): Sentence => ({ id, tr: `cümle ${id}`, occ: [[ep, at, at + 1000]] });
const all = [s(1, 2, 5000), s(2, 1, 9000), s(3, 1, 1000), s(4, 1, 3000), s(5, 2, 1000), s(6, 3, 0)];
const ids = (b: { items: { id: number }[] }[]) => b.map(x => x.items.map(i => i.id));

describe('planBatches', () => {
  it('sends only never-translated sentences without --keep-models, in episode and subtitle order', () => {
    const done = new Map([[4, 'claude-code/claude-haiku-5-5']]);
    expect(ids(planBatches(all, done, {}, { size: 2 }))).toEqual([[3, 2], [5, 1], [6]]);
  });
  it('puts new sentences first, then redoes rows from models outside keepModels', () => {
    const done = new Map([[1, 'openai/gpt-6.1-sol'], [3, 'claude-code/claude-sonnet-5-5'], [5, 'claude-code/claude-haiku-5-5'], [6, 'openai-codex/gpt-6.1-sol']]);
    const b = planBatches(all, done, {}, { size: 10, keepModels: ['openai/gpt-6.1-sol', 'openai-codex/gpt-6.1-sol'] });
    expect(ids(b)).toEqual([[4, 2], [3], [5]]);
    expect(b.map(x => x.name)).toEqual(['ep001-1-4', 'ep001-r1-3', 'ep002-r1-5']);
  });
  it('filters episodes and attaches overlapping English cues', () => {
    const en = { 1: [[0, 1200, 'Hello'], [2500, 3500, 'There'], [20000, 21000, 'Far']] as [number, number, string][] };
    const b = planBatches(all, new Map(), en, { size: 10, episodes: [1] });
    expect(b[0].items.map(i => [i.n, i.id, i.en])).toEqual([[1, 3, 'Hello / There'], [2, 4, 'There'], [3, 2, undefined]]);
  });
});

describe('parseChatgptUsage', () => {
  it('reads primary_window.used_percent as a fraction', () => {
    expect(parseChatgptUsage({ plan_type: 'pro', rate_limit: { primary_window: { used_percent: 18, reset_at: 1 } } })).toBe(0.18);
  });
  it('throws when the field is missing or not a number', () => {
    expect(() => parseChatgptUsage({ rate_limit: {} })).toThrow();
    expect(() => parseChatgptUsage({ rate_limit: { primary_window: { used_percent: '18' } } })).toThrow();
    expect(() => parseChatgptUsage(null)).toThrow();
  });
});
