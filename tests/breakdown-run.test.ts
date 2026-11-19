import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePiOutput, runBreakdown, type PiResult } from '../pipeline/breakdown';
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

describe('--max-items', () => {
  it('caps sentences per batch, so one bad sentence sinks only its own small batch', async () => {
    const f = fake([], ok([3])); // every batch answers sentence 3 wrongly
    const { code } = await run(f.runPi, { maxItems: 1 });
    expect(code).toBe(0);
    expect(f.calls.length).toBe(1 + 4); // probe + one batch per sentence
    expect(q('SELECT id FROM breakdowns ORDER BY id').map(r => r.id)).toEqual([1, 2, 4]);
    expect(q('SELECT sent FROM breakdown_runs').map(r => r.sent)).toEqual([1, 1, 1, 1]);
  });
  it('defaults to 120 sentences a batch', async () => {
    const f = fake([], ok());
    await run(f.runPi);
    expect(f.calls.length).toBe(2);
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
    expect(['overloaded', 'HTTP 502 Bad Gateway', 'timed out after 20 minutes', 'fetch failed', 'ECONNRESET'].map(errorKind)).toEqual(Array(5).fill('transient'));
    expect(['invalid model id', 'pi exited 1 with no reply: (no stderr)'].map(errorKind)).toEqual(['other', 'other']);
  });
});

// Pi --mode json lines for one assistant message.
const event = (m: object) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', provider: 'openai', content: [], ...m } });

describe('Pi output', () => {
  it('uses only the last assistant message_end, so a Pi-internal retry after an overload stores the rows with one call', async () => {
    const calls: string[] = [];
    const runPi = async (p: string) => {
      calls.push(p);
      if (p === 'Reply with []') return { text: '[]', provider: 'openai' };
      const out = [event({ errorMessage: 'Our servers are currently overloaded.' }), event({ content: [{ type: 'text', text: answer(p) }], usage: { input: 1, output: 2 } })].join('\n');
      return parsePiOutput(out, '', 0);
    };
    const { code } = await run(runPi);
    expect(code).toBe(0);
    expect(calls).toHaveLength(2); // probe + one batch call
    expect(q('SELECT COUNT(*) n FROM breakdowns')).toEqual([{ n: 4 }]);
    expect(q('SELECT tokens, error FROM breakdown_runs')).toEqual([{ tokens: '{"in":1,"out":2}', error: null }]);
  });
  it('classifies stderr when Pi exits without a reply', () => {
    const kind = (stderr: string) => errorKind(parsePiOutput('', stderr, 1).error!);
    expect(kind('Error: 503 Service Unavailable')).toBe('transient');
    expect(kind('Error: 429 rate limit exceeded')).toBe('refusal');
    expect(kind('Error: not logged in to openai; run pi login')).toBe('other');
    expect(kind('Unknown model openai/gpt-x')).toBe('other');
    expect(kind('')).toBe('other');
  });
  it('an unexplained Pi exit stops the run with exit 1 after one call', async () => {
    const f = fake([() => parsePiOutput('', 'Error: authentication failed', 1)], ok());
    const { code, logs } = await run(f.runPi);
    expect(code).toBe(1);
    expect(f.calls).toHaveLength(2);
    expect(logs.at(-1)).toContain('STOPPED: unexpected error');
  });
});

describe('order of checks', () => {
  it('a wrong provider is fatal even when its error looks like a refusal or an overload', async () => {
    const probe429 = async () => ({ text: '', provider: 'openrouter', error: '429 Too Many Requests' });
    expect((await run(probe429)).code).toBe(1);
    const f = fake([() => ({ text: '', provider: 'openrouter', error: 'overloaded' })], ok());
    expect((await run(f.runPi)).code).toBe(1);
    expect(f.calls).toHaveLength(2); // no backoff retry
  });
  it('a worker sleeping in backoff sends nothing after another worker stops the run', async () => {
    const items = Array.from({ length: 125 }, (_, i) => ({ id: 100 + i, tr: `Söz${i}.` })); // 2 batches
    sentences.push(...items);
    try {
      writeFileSync(join(dir, 'sentences.jsonl'), sentences.map((s, i) => JSON.stringify({ ...s, occ: [[1, i * 1000, i * 1000 + 500]] })).join('\n'));
      const d = new Database(join(dir, 'llm.sqlite'));
      for (const s of items) d.run("INSERT INTO results VALUES (?, 'A1', 's', 'l', 'c', 'm', 'b', 't')", [s.id]);
      d.close();
      let batchCalls = 0;
      const runPi = async (p: string): Promise<PiResult> => {
        if (p === 'Reply with []') return { text: '[]', provider: 'openai' };
        batchCalls++;
        if (batchCalls === 1) return { text: '', provider: 'openai', error: 'overloaded' }; // worker 1 backs off
        await Bun.sleep(5);
        return { text: '', provider: 'openai', error: 'quota exceeded' }; // worker 2 stops the run
      };
      const { code } = await run(runPi, { concurrency: 2, backoffMs: [50, 50, 50] });
      expect(code).toBe(EXIT_REFUSED);
      expect(batchCalls).toBe(2);
    } finally { sentences.splice(4); }
  });
});

describe('undecodable output', () => {
  it('charges no attempt, splits the batch, and isolates the one sentence the model cannot answer', async () => {
    const items = Array.from({ length: 36 }, (_, i) => ({ id: 100 + i, tr: `Söz${i}.` }));
    sentences.splice(0, 4, ...items);
    try {
      writeFileSync(join(dir, 'sentences.jsonl'), sentences.map((s, i) => JSON.stringify({ ...s, occ: [[1, i * 1000, i * 1000 + 500]] })).join('\n'));
      const d = new Database(join(dir, 'llm.sqlite'));
      d.run('DELETE FROM results');
      for (const s of items) d.run("INSERT INTO results VALUES (?, 'A1', 's', 'l', 'c', 'm', 'b', 't')", [s.id]);
      d.close();
      const sizes: number[] = [];
      // Any batch containing Söz7 comes back truncated.
      const f = fake([], p => {
        const n = JSON.parse(p.slice(p.lastIndexOf('Input:\n') + 7)).length;
        sizes.push(n);
        return p.includes('"Söz7."') ? { text: '[{"n":1,"words":[{"w":"x"', provider: 'openai' } : { text: answer(p), provider: 'openai' };
      });
      const { code } = await run(f.runPi);
      expect(code).toBe(0);
      // 36 → halves of 18; the bad 18 → halves of 9; the bad 9 (≤ 15) → single sentences; then the good 9 and the good 18.
      expect(sizes).toEqual([36, 18, 9, ...Array(9).fill(1), 9, 18]);
      expect(q('SELECT id, attempts FROM breakdown_attempts')).toEqual([{ id: 107, attempts: 1 }]);
      expect(q('SELECT COUNT(*) n FROM breakdowns')).toEqual([{ n: 35 }]);
      expect(q('SELECT COUNT(*) n FROM breakdown_runs WHERE error LIKE \'undecodable%\'')).toEqual([{ n: 4 }]);
    } finally { sentences.splice(0, sentences.length, { id: 1, tr: 'Bir iki.' }, { id: 2, tr: 'Üç.' }, { id: 3, tr: 'Dört beş altı.' }, { id: 4, tr: 'Yedi.' }); }
  });
});

describe('fix round 3', () => {
  it('classifies a 503 that sits outside the last 300 characters of a long stderr as transient', () => {
    const r = parsePiOutput('', 'Error: 503 Service Unavailable\n' + 'stack frame\n'.repeat(100), 1);
    expect(errorKind(r.error!)).toBe('transient');
  });
  it('an empty final reply stops at the probe with exit 1 before any batch is sent', async () => {
    const calls: string[] = [];
    const runPi = async (p: string) => { calls.push(p); return parsePiOutput(event({}), '', 0); };
    expect((await run(runPi)).code).toBe(1);
    expect(calls).toEqual(['Reply with []']);
  });
  it('an empty reply in a worker is retried with backoff, without halving or attempts', async () => {
    const empty: Step = () => parsePiOutput(event({}), '', 0);
    const f = fake([empty, empty], ok());
    const { code, logs } = await run(f.runPi);
    expect(code).toBe(0);
    expect(f.calls).toHaveLength(4); // probe + 2 empty + 1 good, all the full batch
    expect(logs.filter(l => l.includes('retry'))).toHaveLength(2);
    expect(q('SELECT COUNT(*) n FROM breakdowns')).toEqual([{ n: 4 }]);
    expect(q('SELECT COUNT(*) n FROM breakdown_attempts')).toEqual([{ n: 0 }]);
  });
  it('an empty reply after all retries records the batch as failed, unsplit and without attempts', async () => {
    const empty: Step = () => parsePiOutput(event({}), '', 0);
    const all4 = fake([empty, empty, empty, empty], ok());
    expect((await run(all4.runPi)).code).toBe(0);
    expect(all4.calls).toHaveLength(5); // probe + 4 tries of the one batch, never split
    expect(q('SELECT ok, error FROM breakdown_runs')).toEqual([{ ok: 0, error: 'empty assistant reply' }]);
    expect(q('SELECT COUNT(*) n FROM breakdown_attempts')).toEqual([{ n: 0 }]);
  });
});
