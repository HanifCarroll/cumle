import { Hono } from 'hono';
import type { AppEnv } from './env';

export const media = new Hono<AppEnv>();

const CACHE = 'private, max-age=31536000, immutable';
const OPEN_INITIAL_CAP = 786_432; // 768 KB covers ftyp + full moov atom in 1 request
const OPEN_SEEK_CAP = 262_144; // 256 KB (~56s of 36 kbps mono AAC)

type ParsedRange =
  | { kind: 'exact'; start: number; end: number }
  | { kind: 'open'; start: number }
  | { kind: 'suffix'; suffix: number }
  | 'invalid';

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

function parseByteRange(header: string): ParsedRange {
  const m = header.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return 'invalid';
  if (!m[1]) {
    const suffix = Number(m[2]);
    return Number.isSafeInteger(suffix) && suffix > 0 ? { kind: 'suffix', suffix } : 'invalid';
  }
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start) || start < 0) return 'invalid';
  if (!m[2]) return { kind: 'open', start };
  const end = Number(m[2]);
  if (!Number.isSafeInteger(end) || end < start) return 'invalid';
  return { kind: 'exact', start, end };
}

async function streamBody(obj: R2ObjectBody, status: number, headers: HeadersInit): Promise<Response> {
  if ('Bun' in globalThis && typeof obj.arrayBuffer === 'function') {
    return new Response(await obj.arrayBuffer(), { status, headers });
  }
  return new Response(obj.body, { status, headers });
}

function rangeNotSatisfiable(total: number) {
  return new Response(null, {
    status: 416,
    headers: { 'Content-Range': `bytes */${total}`, 'Accept-Ranges': 'bytes' },
  });
}

async function handleAudio(c: any, isHead: boolean) {
  const ep = parseEp(c.req.param('ep'));
  if (!ep) return c.json({ error: 'invalid_request' }, 400);
  const bucket = c.env.MEDIA as R2Bucket | undefined;
  if (!bucket) return c.json({ error: 'not_found' }, 404);

  const key = `audio/ep${String(ep).padStart(3, '0')}.m4a`;
  const rangeHeader = c.req.header('Range');

  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader);
    if (parsed === 'invalid') {
      const head = await bucket.head(key);
      if (!head) return c.json({ error: 'not_found' }, 404);
      return rangeNotSatisfiable(head.size);
    }

    if (isHead || parsed.kind === 'suffix') {
      const head = await bucket.head(key);
      if (!head) return c.json({ error: 'not_found' }, 404);
      const start = parsed.kind === 'suffix' ? Math.max(0, head.size - parsed.suffix) : parsed.start;
      if (start >= head.size) return rangeNotSatisfiable(head.size);
      const end = parsed.kind === 'exact'
        ? Math.min(head.size - 1, parsed.end)
        : parsed.kind === 'suffix'
          ? head.size - 1
          : Math.min(head.size - 1, start + (start === 0 ? OPEN_INITIAL_CAP : OPEN_SEEK_CAP) - 1);
      const length = end - start + 1;
      const obj = isHead ? null : await bucket.get(key, { range: { offset: start, length } });
      if (!isHead && !obj) return c.json({ error: 'not_found' }, 404);
      const h = {
        'Content-Type': 'audio/mp4',
        'Content-Range': `bytes ${start}-${end}/${head.size}`,
        'Content-Length': String(length),
        'Accept-Ranges': 'bytes',
        'Cache-Control': CACHE,
        ETag: head.httpEtag,
      };
      return isHead ? new Response(null, { status: 206, headers: h }) : streamBody(obj!, 206, h);
    }

    const reqLength = parsed.kind === 'exact'
      ? parsed.end - parsed.start + 1
      : (parsed.start === 0 ? OPEN_INITIAL_CAP : OPEN_SEEK_CAP);

    let obj: R2ObjectBody | null = null;
    try {
      obj = await bucket.get(key, { range: { offset: parsed.start, length: reqLength } });
    } catch {
      const head = await bucket.head(key);
      if (!head) return c.json({ error: 'not_found' }, 404);
      return rangeNotSatisfiable(head.size);
    }

    if (!obj) return c.json({ error: 'not_found' }, 404);
    if (parsed.start >= obj.size) return rangeNotSatisfiable(obj.size);
    const end = Math.min(obj.size - 1, parsed.start + reqLength - 1);
    const length = end - parsed.start + 1;
    const h = {
      'Content-Type': 'audio/mp4',
      'Content-Range': `bytes ${parsed.start}-${end}/${obj.size}`,
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      'Cache-Control': CACHE,
      ETag: obj.httpEtag,
    };
    return streamBody(obj, 206, h);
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
