import { Hono } from 'hono';
import type { AppEnv } from './env';

export const media = new Hono<AppEnv>();

const CACHE = 'private, max-age=31536000, immutable';

async function streamBody(obj: R2ObjectBody, status: number, headers: HeadersInit): Promise<Response> {
  if ('Bun' in globalThis && typeof obj.arrayBuffer === 'function') {
    return new Response(await obj.arrayBuffer(), { status, headers });
  }
  return new Response(obj.body, { status, headers });
}

function parseEp(raw: string): number | null {
  if (!/^[1-9]\d{0,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 104 ? n : null;
}

function parseSheet(raw: string): number | null {
  if (!/^[1-9]\d?$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 99 ? n : null;
}

function parseByteRange(header: string, total: number): { start: number; end: number } | 'invalid' {
  const m = header.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2]) || total <= 0) return 'invalid';
  let start: number;
  let end: number;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || end < start) return 'invalid';
  }
  return { start, end };
}

async function handleAudio(c: any, isHead: boolean) {
  const ep = parseEp(c.req.param('ep'));
  if (!ep) return c.json({ error: 'invalid_request' }, 400);
  const bucket = c.env.MEDIA as R2Bucket | undefined;
  if (!bucket) return c.json({ error: 'not_found' }, 404);

  const key = `audio/ep${String(ep).padStart(3, '0')}.m4a`;
  const rangeHeader = c.req.header('Range');

  if (rangeHeader) {
    const head = await bucket.head(key);
    if (!head) return c.json({ error: 'not_found' }, 404);
    const parsed = parseByteRange(rangeHeader, head.size);
    if (parsed === 'invalid') {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${head.size}`, 'Accept-Ranges': 'bytes' } });
    }
    const length = parsed.end - parsed.start + 1;
    const obj = isHead ? null : await bucket.get(key, { range: { offset: parsed.start, length } });
    if (!isHead && !obj) return c.json({ error: 'not_found' }, 404);
    const h = {
      'Content-Type': 'audio/mp4',
      'Content-Range': `bytes ${parsed.start}-${parsed.end}/${head.size}`,
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      'Cache-Control': CACHE,
      ETag: head.httpEtag,
    };
    return isHead ? new Response(null, { status: 206, headers: h }) : streamBody(obj!, 206, h);
  }

  const obj = isHead ? await bucket.head(key) : await bucket.get(key);
  if (!obj) return c.json({ error: 'not_found' }, 404);
  const h = {
    'Content-Type': 'audio/mp4',
    'Content-Length': String(obj.size),
    'Accept-Ranges': 'bytes',
    'Cache-Control': CACHE,
    ETag: obj.httpEtag,
  };
  return isHead ? new Response(null, { status: 200, headers: h }) : streamBody(obj as R2ObjectBody, 200, h);
}

media.get('/audio/:ep', c => handleAudio(c, false));
media.on('HEAD', '/audio/:ep', c => handleAudio(c, true));

async function handleSheet(c: any, isHead: boolean) {
  const ep = parseEp(c.req.param('ep'));
  const sheet = parseSheet(c.req.param('sheet'));
  if (!ep || !sheet) return c.json({ error: 'invalid_request' }, 400);
  const bucket = c.env.MEDIA as R2Bucket | undefined;
  if (!bucket) return c.json({ error: 'not_found' }, 404);

  const key = `sheets/ep${String(ep).padStart(3, '0')}/sheet-${String(sheet).padStart(2, '0')}.webp`;
  const obj = isHead ? await bucket.head(key) : await bucket.get(key);
  if (!obj) return c.json({ error: 'not_found' }, 404);
  const h = {
    'Content-Type': 'image/webp',
    'Content-Length': String(obj.size),
    'Cache-Control': CACHE,
    ETag: obj.httpEtag,
  };
  return isHead ? new Response(null, { status: 200, headers: h }) : streamBody(obj as R2ObjectBody, 200, h);
}

media.get('/sheet/:ep/:sheet', c => handleSheet(c, false));
media.on('HEAD', '/sheet/:ep/:sheet', c => handleSheet(c, true));
