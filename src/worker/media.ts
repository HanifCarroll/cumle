// R2 HTTP Range audio/sprite streaming and standalone .m4a clip slicing endpoints.
import { Hono } from 'hono';
import type { AppEnv } from './env';
import {
  buildMp4Clip,
  computeFrameWindow,
  parseMp4AudioIndex,
  parseMp4Header,
  type Mp4AudioIndex,
} from './mp4-clip';

export const media = new Hono<AppEnv>();

const CACHE = 'private, max-age=31536000, immutable';
const OPEN_INITIAL_CAP = 786_432; // 768 KB covers ftyp + full moov atom in 1 request
const OPEN_SEEK_CAP = 262_144; // 256 KB (~56s of 36 kbps mono AAC)
const MAX_CLIP_MS = 30_000;
const MAX_INDEX_CACHE = 4;

const indexCache = new Map<string, Mp4AudioIndex>();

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

function parseClipWindow(sRaw?: string, eRaw?: string): { startMs: number; endMs: number } | null {
  if (!sRaw || !eRaw || !/^\d+$/.test(sRaw) || !/^\d+$/.test(eRaw)) return null;
  const startMs = Number(sRaw);
  const endMs = Number(eRaw);
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs)) return null;
  if (startMs < 0 || endMs <= startMs || endMs - startMs > MAX_CLIP_MS) return null;
  return { startMs, endMs };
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

async function loadAudioIndex(bucket: R2Bucket, key: string): Promise<Mp4AudioIndex | null> {
  const cached = indexCache.get(key);
  if (cached) {
    indexCache.delete(key);
    indexCache.set(key, cached);
    return cached;
  }

  const headObj = await bucket.get(key, { range: { offset: 0, length: OPEN_INITIAL_CAP } });
  if (!headObj) return null;
  const headBytes = new Uint8Array(await headObj.arrayBuffer());
  const hdr = parseMp4Header(headBytes);

  let headerBuf: Uint8Array;
  if (hdr && hdr.moovEnd <= headBytes.byteLength) {
    headerBuf = headBytes.subarray(0, hdr.moovEnd);
  } else if (hdr && hdr.moovEnd > headBytes.byteLength) {
    const tailLen = hdr.moovEnd - headBytes.byteLength;
    const tailObj = await bucket.get(key, { range: { offset: headBytes.byteLength, length: tailLen } });
    if (!tailObj) return null;
    const tailBytes = new Uint8Array(await tailObj.arrayBuffer());
    headerBuf = new Uint8Array(headBytes.byteLength + tailBytes.byteLength);
    headerBuf.set(headBytes, 0);
    headerBuf.set(tailBytes, headBytes.byteLength);
  } else {
    const fullObj = await bucket.get(key);
    if (!fullObj) return null;
    headerBuf = new Uint8Array(await fullObj.arrayBuffer());
  }

  const index = parseMp4AudioIndex(headerBuf);
  if (indexCache.size >= MAX_INDEX_CACHE) {
    const oldest = indexCache.keys().next().value;
    if (oldest !== undefined) indexCache.delete(oldest);
  }
  indexCache.set(key, index);
  return index;
}

async function handleClip(c: any, isHead: boolean) {
  const ep = parseEp(c.req.param('ep'));
  const win = parseClipWindow(c.req.query('s'), c.req.query('e'));
  if (!ep || !win) return c.json({ error: 'invalid_request' }, 400);
  const bucket = c.env.MEDIA as R2Bucket | undefined;
  if (!bucket) return c.json({ error: 'not_found' }, 404);

  const key = `audio/ep${String(ep).padStart(3, '0')}.m4a`;
  const index = await loadAudioIndex(bucket, key);
  if (!index) return c.json({ error: 'not_found' }, 404);

  const { firstFrame, lastFrame, byteStart, byteEnd } = computeFrameWindow(index, win.startMs, win.endMs);
  const frameObj = await bucket.get(key, { range: { offset: byteStart, length: byteEnd - byteStart } });
  if (!frameObj) return c.json({ error: 'not_found' }, 404);
  const rawFrames = new Uint8Array(await frameObj.arrayBuffer());
  const clip = buildMp4Clip(index, firstFrame, lastFrame, rawFrames);

  const rangeHeader = c.req.header('Range');
  if (rangeHeader) {
    const parsed = parseByteRange(rangeHeader);
    if (parsed === 'invalid') return rangeNotSatisfiable(clip.byteLength);
    const start = parsed.kind === 'suffix' ? Math.max(0, clip.byteLength - parsed.suffix) : parsed.start;
    if (start >= clip.byteLength) return rangeNotSatisfiable(clip.byteLength);
    const end = parsed.kind === 'exact' ? Math.min(clip.byteLength - 1, parsed.end) : clip.byteLength - 1;
    const slice = clip.subarray(start, end + 1);
    const h = {
      'Content-Type': 'audio/mp4',
      'Content-Range': `bytes ${start}-${end}/${clip.byteLength}`,
      'Content-Length': String(slice.byteLength),
      'Accept-Ranges': 'bytes',
      'Cache-Control': CACHE,
    };
    return isHead ? new Response(null, { status: 206, headers: h }) : new Response(slice, { status: 206, headers: h });
  }

  const h = {
    'Content-Type': 'audio/mp4',
    'Content-Length': String(clip.byteLength),
    'Accept-Ranges': 'bytes',
    'Cache-Control': CACHE,
  };
  return isHead ? new Response(null, { status: 200, headers: h }) : new Response(clip, { status: 200, headers: h });
}

media.get('/clip/:ep', c => handleClip(c, false));
media.on('HEAD', '/clip/:ep', c => handleClip(c, true));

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
