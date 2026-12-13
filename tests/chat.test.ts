import { describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import app from '../src/index';
import { buildTutorSystemPrompt, createChatHandler } from '../src/worker/chat';
import type { AppEnv, Env } from '../src/worker/env';

function testEnv(extra: Partial<Env> = {}): Env {
  return {
    DB: {} as D1Database,
    ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
    DEV_ALLOW_INSECURE: 'true',
    DEEPSEEK_API_KEY: 'sk-test-secret',
    ...extra,
  };
}

describe('chat endpoint and DeepSeek prompt builder', () => {
  it('embeds full on-screen context into the tutor system prompt', () => {
    const prompt = buildTutorSystemPrompt({
      view: 'cards',
      card: {
        tr: 'Olmaz olmaz, bunu yapmaz, yapamaz.',
        level: 'A2',
        tags: [{ id: 'not-me', label: '-me / -ma / -mez / -maz' }, { id: 'cant-eme', label: '-eme / -ama (can’t)' }],
        words: [{ word: 'yapmaz', base: 'yapmak', meaning: "he won't do it", parts: '-maz negative general present' }],
        selectedWord: { index: 4, word: 'yapamaz', base: 'yapmak', parts: '-amaz cannot' },
      },
    });
    expect(prompt).toContain('Olmaz olmaz, bunu yapmaz, yapamaz.');
    expect(prompt).toContain('cant-eme');
    expect(prompt).toContain('selectedWord');
    expect(prompt).toContain('SCREEN_CONTEXT:');
  });

  it('fails closed behind Access and enforces validation / 503 when unconfigured', async () => {
    const blocked = await app.fetch(
      new Request('https://cumle.hanifcarroll.com/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ context: { view: 'cards' }, messages: [{ role: 'user', content: 'hi' }] }),
      }),
      testEnv({ DEV_ALLOW_INSECURE: undefined }),
    );
    expect(blocked.status).toBe(403);

    const noKey = await app.fetch(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ context: { view: 'cards' }, messages: [{ role: 'user', content: 'hi' }] }),
      }),
      testEnv({ DEEPSEEK_API_KEY: undefined }),
    );
    expect(noKey.status).toBe(503);

    const badMsgs = await app.fetch(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ context: { view: 'cards' }, messages: [{ role: 'assistant', content: 'only assistant' }] }),
      }),
      testEnv(),
    );
    expect(badMsgs.status).toBe(400);
  });

  it('forwards deepseek-flash with thinking disabled and handles JSON + streaming SSE', async () => {
    let seenBody: any = null;
    let seenAuth = '';
    const mockFetch = (async (_url: string, init?: RequestInit) => {
      seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
      seenBody = JSON.parse(String(init?.body ?? '{}'));
      if (!seenBody.stream) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: 'Because `-a-` adds ability.' } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const sse = [
        'data: {"choices":[{"delta":{"content":"Add "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"`-a-`."}}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as unknown as typeof fetch;

    const testApp = new Hono<AppEnv>();
    testApp.post('/api/chat', createChatHandler(mockFetch));

    const jsonRes = await testApp.fetch(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: { view: 'cards', card: { tr: 'Yapamaz.' } },
          messages: [{ role: 'user', content: 'Why -a-?' }],
          stream: false,
        }),
      }),
      testEnv(),
    );
    expect(jsonRes.status).toBe(200);
    expect(await jsonRes.json()).toEqual({ reply: 'Because `-a-` adds ability.', model: 'deepseek-flash' });
    expect(seenAuth).toBe('Bearer sk-test-secret');
    expect(seenBody.model).toBe('deepseek-flash');
    expect(seenBody.thinking).toEqual({ type: 'disabled' });
    expect(seenBody.messages[0].role).toBe('system');
    expect(seenBody.messages[1]).toEqual({ role: 'user', content: 'Why -a-?' });

    const streamRes = await testApp.fetch(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: { view: 'episodes', ep: 23 },
          messages: [
            { role: 'user', content: 'What is happening?' },
            { role: 'assistant', content: 'They are arguing.' },
            { role: 'user', content: 'Give one more example.' },
          ],
          stream: true,
        }),
      }),
      testEnv(),
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('Content-Type')).toContain('text/event-stream');
    const text = await streamRes.text();
    expect(text).toContain('data: {"delta":"Add "}');
    expect(text).toContain('data: {"delta":"`-a-`."}');
    expect(text).toContain('data: [DONE]');
  });

  it('allows /api/chat bodies between 10 KB and 64 KB and rejects > 64 KB with 413', async () => {
    const bigCtx = { view: 'cards', pad: 'a'.repeat(11_000) };
    const over10k = await app.fetch(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': '12000' },
        body: JSON.stringify({ context: bigCtx, messages: [{ role: 'user', content: 'hi' }] }),
      }),
      testEnv({ DEEPSEEK_API_KEY: undefined }),
    );
    // Passed the 10 KB middleware guard and reached /api/chat key check -> 503.
    expect(over10k.status).toBe(503);

    const over64k = await app.fetch(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': '70000' },
        body: JSON.stringify({ context: { view: 'cards' }, messages: [{ role: 'user', content: 'x'.repeat(65_000) }] }),
      }),
      testEnv(),
    );
    expect(over64k.status).toBe(413);
  });
});
