// DeepSeek SSE tutor handler receiving invisible structured screen context from all four UI views.
import type { Context } from 'hono';
import type { AppEnv } from './env';

export type ChatMessage = {
  role: 'user' | 'assistant';
  content: string;
};

export type ScreenContext = {
  view: 'cards' | 'episodes' | 'sprint' | 'lessons';
  [k: string]: unknown;
};

const VALID_VIEWS = new Set(['cards', 'episodes', 'sprint', 'lessons']);
const MAX_TURNS = 24;
const MAX_MSG_CHARS = 4000;
const MAX_CTX_CHARS = 16_000;
const MAX_BODY_BYTES = 64_000;
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';

export function buildTutorSystemPrompt(context: ScreenContext): string {
  const ctxJson = JSON.stringify(context);
  return [
    'You are a concise, accurate Turkish language tutor embedded inside Cümle (flashcards and reading practice from the Turkish show Leyla ile Mecnun).',
    'The user is an English-speaking learner practicing Turkish reading, listening, and suffix patterns.',
    '',
    'Guidelines:',
    '- Answer directly in clear plain English using clean Markdown (short paragraphs, **bold** emphasis, inline `code` for Turkish words and suffixes, and concise bullet lists when comparing forms).',
    '- Base your explanation on everything currently visible in SCREEN_CONTEXT below: the Turkish sentence, word-by-word glosses, suffix parts, grammar tags, episode dialogue lines, sprint question/feedback, or open grammar lesson.',
    '- When explaining morphology or grammar, show the stem + suffix pieces clearly, explain vowel harmony or consonant softening when relevant, and contrast confusingly similar forms (such as `-me/-maz` "not/won’t" vs. `-eme/-amaz` "can’t").',
    '- Support natural conversational follow-up questions across turns without repeating things already explained unless asked.',
    '- Keep answers focused and easy to read quickly unless the learner asks for more depth or extra examples.',
    '',
    'SCREEN_CONTEXT:',
    '```json',
    ctxJson,
    '```',
  ].join('\n');
}

function normalizeContext(raw: unknown): ScreenContext | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.view !== 'string' || !VALID_VIEWS.has(rec.view)) return null;
  const base: ScreenContext = { ...rec, view: rec.view as ScreenContext['view'] };
  if (JSON.stringify(base).length <= MAX_CTX_CHARS) return base;

  // Trim bulky line lists first before rejecting oversized screen context.
  if (Array.isArray(rec.visibleLines)) {
    const trimmed: ScreenContext = { ...base, visibleLines: rec.visibleLines.slice(0, 8) };
    if (JSON.stringify(trimmed).length <= MAX_CTX_CHARS) return trimmed;
  }
  return null;
}

function normalizeMessages(raw: unknown): ChatMessage[] | null {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_TURNS) return null;
  const out: ChatMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const { role, content } = item as { role?: unknown; content?: unknown };
    if (role !== 'user' && role !== 'assistant') return null;
    if (typeof content !== 'string') return null;
    const text = content.trim();
    if (!text || text.length > MAX_MSG_CHARS) return null;
    out.push({ role, content: text });
  }
  if (out[out.length - 1]?.role !== 'user') return null;
  return out;
}

function streamDeepSeekSse(upstreamBody: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = '';
  let sentDone = false;

  return upstreamBody.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf('\n');
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            if (!sentDone) {
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              sentDone = true;
            }
            continue;
          }
          try {
            const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
            const delta = parsed?.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta.length > 0) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta })}\n\n`));
            }
          } catch {
            // Ignore malformed keepalive/partial SSE frames.
          }
        }
      },
      flush(controller) {
        if (buffer.trim().startsWith('data:')) {
          const payload = buffer.trim().slice(5).trim();
          if (payload && payload !== '[DONE]') {
            try {
              const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
              const delta = parsed?.choices?.[0]?.delta?.content;
              if (typeof delta === 'string' && delta.length > 0) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta })}\n\n`));
              }
            } catch { /* ignore */ }
          }
        }
        if (!sentDone) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        }
      },
    }),
  );
}

export function createChatHandler(fetchImpl: typeof fetch = fetch) {
  return async (c: Context<AppEnv>) => {
    const rawText = await c.req.text();
    if (rawText.length > MAX_BODY_BYTES) return c.json({ error: 'body_too_large' }, 413);

    let body: { context?: unknown; messages?: unknown; stream?: unknown };
    try {
      body = JSON.parse(rawText);
    } catch {
      return c.json({ error: 'invalid_request' }, 400);
    }

    const context = normalizeContext(body?.context);
    const messages = normalizeMessages(body?.messages);
    if (!context || !messages) return c.json({ error: 'invalid_request' }, 400);

    const apiKey = c.env.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) return c.json({ error: 'chat_unconfigured' }, 503);

    const model = c.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash';
    const wantStream = body?.stream !== false;
    const systemPrompt = buildTutorSystemPrompt(context);

    let upstream: Response;
    try {
      upstream = await fetchImpl(DEEPSEEK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: wantStream ? 'text/event-stream' : 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          stream: wantStream,
          max_tokens: 900,
          thinking: { type: 'disabled' },
          messages: [{ role: 'system', content: systemPrompt }, ...messages],
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return c.json({ error: 'upstream_error' }, 502);
    }

    if (!upstream.ok) return c.json({ error: 'upstream_error' }, 502);

    if (!wantStream) {
      const data = (await upstream.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const reply = data?.choices?.[0]?.message?.content ?? '';
      return c.json({ reply, model });
    }

    if (!upstream.body) return c.json({ error: 'upstream_error' }, 502);
    return new Response(streamDeepSeekSse(upstream.body), {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-store',
      },
    });
  };
}

export const handleChat = createChatHandler();
