import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBreakdown, type PiResult } from '../pipeline/breakdown';
import { errorKind, EXIT_REFUSED, takeLock } from '../pipeline/breakdown-state';

// Synthetic sentences only, with a fake Pi runner.
let dir: string;
const sentences = [{ id: 1, tr: 'Bir iki.' }, { id: 2, tr: 'Üç.' }, { id: 3, tr: 'Dört beş altı.' }, { id: 4, tr: 'Yedi.' }];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cumle-run-'));
  writeFileSync(join(dir, 'sentences.jsonl'), sentences.map((s, i) => JSON.stringify({ ...s, occ: [[1, i * 1000, i * 1000 + 500]] })).join('\n'));
  const d = new Database(join(dir, 'llm.sqlite'));
  d.run('CREATE TABLE results(id INTEGER PRIMARY KEY, level TEXT, type TEXT, literal TEXT, colloquial TEXT, model TEXT, batch TEXT, at TEXT)');
  for (const s of sentences) d.run("INSERT INTO results VALUES (?, 'A1', 's', 'l', 'c', 'm', 'b', 't')", [s.id]);
  d.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const card = (w: string) => ({ w, base: w, meaning: 'm', parts: '' });
// Answers every batch correctly except for the ids in `wrong`, which get one word missing.
const answer = (prompt: string, wrong: number[] = []) => {
  const items: { n: number; tr: string }[] = JSON.parse(prompt.slice(prompt.lastIndexOf('Input:\n') + 7));
  return JSON.stringify(items.map(it => {
    const ws = it.tr.replace(/[.]/g, '').split(' ');
    const id = sentences.find(s => s.tr === it.tr)!.id;
    return { n: it.n, words: (wrong.includes(id) ? ws.slice(1) : ws).map(card) };
  }));
};
type Step = (prompt: string) => PiResult;
const fake = (steps: Step[], fallback: Step) => {
  const calls: string[] = [];
  return { calls, runPi: async (p: string) => { calls.push(p); const f = (p === 'Reply with []' ? undefined : steps.shift()) ?? fallback; return p === 'Reply with []' ? { text: '[]', provider: 'openai' } : f(p); } };
};
const ok = (wrong: number[] = []): Step => p => ({ text: answer(p, wrong), provider: 'openai' });
const run = (runPi: (p: string) => Promise<PiResult>, extra: object = {}) => {
  const logs: string[] = [];
  return runBreakdown({ data: dir, model: 'openai/test', runPi, backoffMs: [1, 1, 1], concurrency: 1, log: s => logs.push(s), ...extra }).then(code => ({ code, logs }));
};
const q = (sql: string) => { const d = new Database(join(dir, 'llm.sqlite')); try { return d.query(sql).all() as any[]; } finally { d.close(); } };

describe('lock', () => {
  it('lets one generator per data directory run, and replaces a stale lock', async () => {
    writeFileSync(join(dir, 'breakdown.lock'), String(process.ppid)); // a live process that is not this one
    const f = fake([], ok());
    const { code, logs } = await run(f.runPi);
    expect(code).toBe(0);
    expect(f.calls).toEqual([]);
    expect(logs.join()).toContain(`pid ${process.ppid}`);
    writeFileSync(join(dir, 'breakdown.lock'), '999999999'); // no such process
    expect(takeLock(dir, 4242)).toEqual({ ok: true });
    expect(readFileSync(join(dir, 'breakdown.lock'), 'utf8')).toBe('4242');
    expect(takeLock(dir, 4343)).toEqual({ ok: true }); // 4242 is not running either
  });
  it('releases the lock when the run ends', async () => {
    expect((await run(fake([], ok()).runPi)).code).toBe(0);
    expect(existsSync(join(dir, 'breakdown.lock'))).toBe(false);
  });
});

describe('bounded retries', () => {
  it('counts only sentences that failed, skips them after 3 attempts, and --retry-exhausted clears them', async () => {
    for (let i = 1; i <= 3; i++) {
      const { code, logs } = await run(fake([], ok([3])).runPi);
      expect(code).toBe(0);
      expect(logs.at(-1)).toContain(i < 3 ? 'exhausted=0' : 'exhausted=1 (new this run: 3; all: 3)');
    }
    expect(q('SELECT id, attempts FROM breakdown_attempts')).toEqual([{ id: 3, attempts: 3 }]);
    expect(q('SELECT exhausted FROM breakdown_runs WHERE exhausted IS NOT NULL')).toEqual([{ exhausted: '[3]' }]);
    const skip = fake([], ok());
    expect((await run(skip.runPi)).logs[0]).toContain('pending sentences 0 in 0 batches, 1 skipped');
    expect(skip.calls).toEqual([]);
    const retry = await run(fake([], ok()).runPi, { retryExhausted: true });
    expect(retry.logs.at(-1)).toContain('breakdowns=4 exhausted=0');
  });
  it('a batch rejected as a whole counts attempts only for its invalid sentences', async () => {
    const { code } = await run(fake([ok([1, 2, 3, 4])], ok()).runPi);
    expect(code).toBe(0);
    expect(q('SELECT id FROM breakdown_attempts ORDER BY id').map(r => r.id)).toEqual([1, 2, 3, 4]);
    expect(q('SELECT ok, got FROM breakdown_runs')).toEqual([{ ok: 0, got: 0 }]);
  });
});

describe('exit codes and transient errors', () => {
  it('fails before dispatching when the probe errors or reaches the wrong provider', async () => {
    const calls: string[] = [];
    const bad = (r: PiResult) => async (p: string) => { calls.push(p); return r; };
    expect((await run(bad({ text: '', provider: 'openai', error: 'invalid model id' }))).code).toBe(1);
    expect((await run(bad({ text: '[]', provider: 'openrouter' }))).code).toBe(1);
    expect((await run(bad({ text: '', error: '429 Too Many Requests' }))).code).toBe(EXIT_REFUSED);
    expect(calls).toEqual(['Reply with []', 'Reply with []', 'Reply with []']);
  });
  it('a wrong provider inside a worker stops the run nonzero', async () => {
    const { code, logs } = await run(fake([() => ({ text: '[]', provider: 'openrouter' })], ok()).runPi);
    expect(code).toBe(1);
    expect(logs.at(-1)).toContain('STOPPED: wrong provider openrouter');
  });
  it('a quota refusal stops cleanly with exit 75', async () => {
    const { code } = await run(fake([() => ({ text: '', provider: 'openai', error: 'You have exceeded your usage limit' })], ok()).runPi);
    expect(code).toBe(EXIT_REFUSED);
  });
  it('retries an overloaded batch with backoff and then succeeds', async () => {
    const overloaded: Step = () => ({ text: '', provider: 'openai', error: 'Our servers are currently overloaded. Please try again later.' });
    const f = fake([overloaded, overloaded], ok());
    const { code, logs } = await run(f.runPi);
    expect(code).toBe(0);
    expect(f.calls).toHaveLength(4); // probe + 2 overloaded + 1 good
    expect(logs.filter(l => l.includes('retry'))).toHaveLength(2);
    expect(q('SELECT COUNT(*) n FROM breakdowns')).toEqual([{ n: 4 }]);
  });
  it('after 3 retries records the batch as failed and moves on without stopping', async () => {
    const overloaded: Step = () => ({ text: '', provider: 'openai', error: 'HTTP 503 service unavailable' });
    const items = Array.from({ length: 130 }, (_, i) => ({ id: 100 + i, tr: `Söz${i}.` })); // 2 batches (120-sentence cap)
    sentences.push(...items);
    try {
      writeFileSync(join(dir, 'sentences.jsonl'), sentences.map((s, i) => JSON.stringify({ ...s, occ: [[1, i * 1000, i * 1000 + 500]] })).join('\n'));
      const d = new Database(join(dir, 'llm.sqlite'));
      for (const s of items) d.run("INSERT INTO results VALUES (?, 'A1', 's', 'l', 'c', 'm', 'b', 't')", [s.id]);
      d.close();
      const f = fake([overloaded, overloaded, overloaded, overloaded], ok());
      const { code } = await run(f.runPi);
      expect(code).toBe(0);
      expect(q('SELECT ok, got, error FROM breakdown_runs').map(r => [r.ok, r.got])).toEqual([[0, 0], [1, 14]]);
      expect(q('SELECT COUNT(*) n FROM breakdown_attempts')).toEqual([{ n: 0 }]); // not a validation failure
    } finally { sentences.splice(4); }
  });
  it('classifies errors', () => {
    expect(['429', 'rate limit reached', 'insufficient credits', 'quota exceeded', 'HTTP 402'].map(errorKind)).toEqual(Array(5).fill('refusal'));
    expect(['overloaded', 'HTTP 502 Bad Gateway', 'timed out after 20 minutes', 'fetch failed', 'ECONNRESET', 'no output (exit 1): '].map(errorKind)).toEqual(Array(6).fill('transient'));
    expect(errorKind('invalid model id')).toBe('other');
  });
});
