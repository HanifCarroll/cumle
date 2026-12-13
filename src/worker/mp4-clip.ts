// Pure ISO BMFF (MP4/M4A) sample-table parser and faststart clip slicer.
export type Mp4AudioIndex = {
  ftyp: Uint8Array;
  stsd: Uint8Array;
  timescale: number;
  mediaTime: number;
  samplesPerFrame: number;
  frameOffsets: Uint32Array;
  frameSizes: Uint32Array;
};

type BoxSpan = { type: string; start: number; headerSize: number; end: number };

const decAscii = (buf: Uint8Array, off: number, len = 4): string =>
  String.fromCharCode(...buf.subarray(off, off + len));

function readBoxAt(buf: Uint8Array, pos: number, limit: number): BoxSpan | null {
  if (pos + 8 > limit) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let size = view.getUint32(pos, false);
  const type = decAscii(buf, pos + 4, 4);
  let headerSize = 8;
  if (size === 1) {
    if (pos + 16 > limit) return null;
    size = Number(view.getBigUint64(pos + 8, false));
    headerSize = 16;
  } else if (size === 0) {
    size = limit - pos;
  }
  if (size < headerSize) return null;
  return { type, start: pos, headerSize, end: pos + size };
}

function findChildBox(buf: Uint8Array, parent: BoxSpan, target: string): BoxSpan | null {
  let pos = parent.start + parent.headerSize;
  const limit = Math.min(parent.end, buf.byteLength);
  while (pos + 8 <= limit) {
    const box = readBoxAt(buf, pos, limit);
    if (!box || box.end > limit) break;
    if (box.type === target) return box;
    pos = box.end;
  }
  return null;
}

export function parseMp4Header(buf: Uint8Array): { ftypEnd: number; moovStart: number; moovEnd: number } | null {
  let pos = 0;
  let ftypEnd = 0;
  while (pos + 8 <= buf.byteLength) {
    const box = readBoxAt(buf, pos, buf.byteLength);
    if (!box) break;
    if (box.type === 'ftyp') ftypEnd = box.end;
    if (box.type === 'moov') return { ftypEnd, moovStart: box.start, moovEnd: box.end };
    if (box.end > buf.byteLength) break;
    pos = box.end;
  }
  return null;
}

export function parseMp4AudioIndex(buf: Uint8Array): Mp4AudioIndex {
  let ftypBox: BoxSpan | null = null;
  let moovBox: BoxSpan | null = null;
  let pos = 0;
  while (pos + 8 <= buf.byteLength) {
    const box = readBoxAt(buf, pos, buf.byteLength);
    if (!box || box.end > buf.byteLength) break;
    if (box.type === 'ftyp') ftypBox = box;
    if (box.type === 'moov') moovBox = box;
    pos = box.end;
  }
  if (!ftypBox || !moovBox) throw new Error('Invalid MP4: missing ftyp or moov');

  let audioTrak: BoxSpan | null = null;
  let trakPos = moovBox.start + moovBox.headerSize;
  while (trakPos + 8 <= moovBox.end) {
    const box = readBoxAt(buf, trakPos, moovBox.end);
    if (!box || box.end > moovBox.end) break;
    if (box.type === 'trak') {
      const mdia = findChildBox(buf, box, 'mdia');
      const hdlr = mdia ? findChildBox(buf, mdia, 'hdlr') : null;
      if (hdlr && decAscii(buf, hdlr.start + hdlr.headerSize + 8, 4) === 'soun') {
        audioTrak = box;
        break;
      }
      if (!audioTrak) audioTrak = box;
    }
    trakPos = box.end;
  }
  if (!audioTrak) throw new Error('Invalid MP4: missing trak');

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let mediaTime = 0;
  const edts = findChildBox(buf, audioTrak, 'edts');
  const elst = edts ? findChildBox(buf, edts, 'elst') : null;
  if (elst) {
    const base = elst.start + elst.headerSize;
    const ver = buf[base];
    const count = view.getUint32(base + 4, false);
    const entrySize = ver === 1 ? 20 : 12;
    for (let i = 0; i < count && base + 8 + (i + 1) * entrySize <= elst.end; i++) {
      const eOff = base + 8 + i * entrySize;
      const mt = ver === 1 ? Number(view.getBigInt64(eOff + 8, false)) : view.getInt32(eOff + 4, false);
      if (mt >= 0) {
        mediaTime = mt;
        break;
      }
    }
  }

  const mdia = findChildBox(buf, audioTrak, 'mdia');
  if (!mdia) throw new Error('Invalid MP4: missing mdia');
  const mdhd = findChildBox(buf, mdia, 'mdhd');
  if (!mdhd) throw new Error('Invalid MP4: missing mdhd');
  const mdhdBase = mdhd.start + mdhd.headerSize;
  const mdhdVer = buf[mdhdBase];
  const timescale = view.getUint32(mdhdBase + (mdhdVer === 1 ? 20 : 12), false);

  const minf = findChildBox(buf, mdia, 'minf');
  const stbl = minf ? findChildBox(buf, minf, 'stbl') : null;
  if (!stbl) throw new Error('Invalid MP4: missing stbl');

  const stsd = findChildBox(buf, stbl, 'stsd');
  const stts = findChildBox(buf, stbl, 'stts');
  const stsc = findChildBox(buf, stbl, 'stsc');
  const stsz = findChildBox(buf, stbl, 'stsz');
  const stco = findChildBox(buf, stbl, 'stco');
  const co64 = stco ? null : findChildBox(buf, stbl, 'co64');
  if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) {
    throw new Error('Invalid MP4: missing sample table boxes');
  }

  const sttsBase = stts.start + stts.headerSize;
  const sttsCount = view.getUint32(sttsBase + 4, false);
  const samplesPerFrame = sttsCount > 0 ? view.getUint32(sttsBase + 12, false) : 1024;

  const stszBase = stsz.start + stsz.headerSize;
  const fixedSize = view.getUint32(stszBase + 4, false);
  const sampleCount = view.getUint32(stszBase + 8, false);
  const frameSizes = new Uint32Array(sampleCount);
  if (fixedSize > 0) {
    frameSizes.fill(fixedSize);
  } else {
    for (let i = 0; i < sampleCount; i++) {
      frameSizes[i] = view.getUint32(stszBase + 12 + i * 4, false);
    }
  }

  const stscBase = stsc.start + stsc.headerSize;
  const stscEntries = view.getUint32(stscBase + 4, false);
  const stscTable: { firstChunk: number; samplesPerChunk: number }[] = [];
  for (let i = 0; i < stscEntries; i++) {
    const off = stscBase + 8 + i * 12;
    stscTable.push({
      firstChunk: view.getUint32(off, false),
      samplesPerChunk: view.getUint32(off + 4, false),
    });
  }

  const chunkCount = stco
    ? view.getUint32(stco.start + stco.headerSize + 4, false)
    : view.getUint32(co64!.start + co64!.headerSize + 4, false);
  const chunkOffsets: number[] = new Array(chunkCount);
  if (stco) {
    const base = stco.start + stco.headerSize + 8;
    for (let i = 0; i < chunkCount; i++) chunkOffsets[i] = view.getUint32(base + i * 4, false);
  } else {
    const base = co64!.start + co64!.headerSize + 8;
    for (let i = 0; i < chunkCount; i++) chunkOffsets[i] = Number(view.getBigUint64(base + i * 8, false));
  }

  const frameOffsets = new Uint32Array(sampleCount);
  let sampleIdx = 0;
  let stscIdx = 0;
  for (let chunkIdx = 0; chunkIdx < chunkCount && sampleIdx < sampleCount; chunkIdx++) {
    const chunkNum = chunkIdx + 1;
    while (stscIdx + 1 < stscTable.length && chunkNum >= stscTable[stscIdx + 1].firstChunk) {
      stscIdx++;
    }
    const perChunk = stscTable[stscIdx]?.samplesPerChunk ?? 0;
    let offset = chunkOffsets[chunkIdx];
    for (let k = 0; k < perChunk && sampleIdx < sampleCount; k++) {
      frameOffsets[sampleIdx] = offset;
      offset += frameSizes[sampleIdx];
      sampleIdx++;
    }
  }
  if (sampleIdx !== sampleCount) throw new Error('Invalid MP4: incomplete chunk-to-sample map');

  return {
    ftyp: buf.slice(ftypBox.start, ftypBox.end),
    stsd: buf.slice(stsd.start, stsd.end),
    timescale,
    mediaTime,
    samplesPerFrame,
    frameOffsets,
    frameSizes,
  };
}

export function computeFrameWindow(index: Mp4AudioIndex, startMs: number, endMs: number) {
  const frameCount = index.frameSizes.length;
  if (!frameCount) throw new Error('Empty audio track');
  const startSec = Math.max(0, startMs / 1000 - 0.05);
  const endSec = Math.max(startSec + 0.3, endMs / 1000 + 0.14);
  const spf = index.samplesPerFrame || 1024;
  const firstFrame = Math.max(0, Math.min(frameCount - 1, Math.floor((startSec * index.timescale + index.mediaTime) / spf) - 1));
  const lastFrame = Math.max(firstFrame, Math.min(frameCount - 1, Math.ceil((endSec * index.timescale + index.mediaTime) / spf)));
  const byteStart = index.frameOffsets[firstFrame];
  const byteEnd = index.frameOffsets[lastFrame] + index.frameSizes[lastFrame];
  return { firstFrame, lastFrame, byteStart, byteEnd };
}

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  let bodyLen = 0;
  for (const p of parts) bodyLen += p.byteLength;
  const out = new Uint8Array(8 + bodyLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let pos = 8;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

const IDENTITY_MATRIX = new Uint8Array([
  0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 64, 0, 0, 0,
]);

export function buildMp4Clip(
  index: Mp4AudioIndex,
  firstFrame: number,
  lastFrame: number,
  rawFrames: Uint8Array,
): Uint8Array {
  if (firstFrame < 0 || lastFrame < firstFrame || lastFrame >= index.frameSizes.length) {
    throw new Error('Frame range out of bounds');
  }
  const numFrames = lastFrame - firstFrame + 1;
  let expectedBytes = 0;
  for (let i = firstFrame; i <= lastFrame; i++) expectedBytes += index.frameSizes[i];
  if (rawFrames.byteLength !== expectedBytes) {
    throw new Error(`Frame byte length mismatch: expected ${expectedBytes}, got ${rawFrames.byteLength}`);
  }

  const spf = index.samplesPerFrame || 1024;
  const totalSamples = numFrames * spf;
  const movieDurationMs = Math.max(1, Math.round((totalSamples * 1000) / index.timescale));

  const mvhdBody = new Uint8Array(100);
  const mvhdView = new DataView(mvhdBody.buffer);
  mvhdView.setUint32(12, 1000, false);
  mvhdView.setUint32(16, movieDurationMs, false);
  mvhdView.setUint32(20, 0x00010000, false);
  mvhdView.setUint16(24, 0x0100, false);
  mvhdBody.set(IDENTITY_MATRIX, 36);
  mvhdView.setUint32(96, 2, false);
  const mvhd = box('mvhd', mvhdBody);

  const tkhdBody = new Uint8Array(84);
  const tkhdView = new DataView(tkhdBody.buffer);
  tkhdView.setUint32(0, 3, false); // flags = enabled + in movie
  tkhdView.setUint32(12, 1, false); // track id
  tkhdView.setUint32(20, movieDurationMs, false);
  tkhdView.setUint16(36, 0x0100, false);
  tkhdBody.set(IDENTITY_MATRIX, 40);
  const tkhd = box('tkhd', tkhdBody);

  const mdhdBody = new Uint8Array(24);
  const mdhdView = new DataView(mdhdBody.buffer);
  mdhdView.setUint32(12, index.timescale, false);
  mdhdView.setUint32(16, totalSamples, false);
  mdhdView.setUint16(20, 0x55c4, false); // 'und'
  const mdhd = box('mdhd', mdhdBody);

  const hdlrName = new TextEncoder().encode('SoundHandler\0');
  const hdlrBody = new Uint8Array(24 + hdlrName.byteLength);
  hdlrBody.set([0x73, 0x6f, 0x75, 0x6e], 8); // 'soun'
  hdlrBody.set(hdlrName, 24);
  const hdlr = box('hdlr', hdlrBody);

  const smhd = box('smhd', new Uint8Array(8));

  const urlBody = new Uint8Array([0, 0, 0, 1]);
  const url = box('url ', urlBody);
  const drefBody = new Uint8Array(8);
  new DataView(drefBody.buffer).setUint32(4, 1, false);
  const dref = box('dref', drefBody, url);
  const dinf = box('dinf', dref);

  const sttsBody = new Uint8Array(16);
  const sttsView = new DataView(sttsBody.buffer);
  sttsView.setUint32(4, 1, false);
  sttsView.setUint32(8, numFrames, false);
  sttsView.setUint32(12, spf, false);
  const stts = box('stts', sttsBody);

  const stscBody = new Uint8Array(20);
  const stscView = new DataView(stscBody.buffer);
  stscView.setUint32(4, 1, false);
  stscView.setUint32(8, 1, false);
  stscView.setUint32(12, numFrames, false);
  stscView.setUint32(16, 1, false);
  const stsc = box('stsc', stscBody);

  const stszBody = new Uint8Array(12 + 4 * numFrames);
  const stszView = new DataView(stszBody.buffer);
  stszView.setUint32(8, numFrames, false);
  for (let i = 0; i < numFrames; i++) {
    stszView.setUint32(12 + i * 4, index.frameSizes[firstFrame + i], false);
  }
  const stsz = box('stsz', stszBody);

  // Measure moov first so stco offset points directly to mdat payload.
  const stcoBody = new Uint8Array(12);
  const stcoView = new DataView(stcoBody.buffer);
  stcoView.setUint32(4, 1, false);
  const stcoPlaceholder = box('stco', stcoBody);

  const stbl = box('stbl', index.stsd, stts, stsc, stsz, stcoPlaceholder);
  const minf = box('minf', smhd, dinf, stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  const trak = box('trak', tkhd, mdia);
  const moov = box('moov', mvhd, trak);

  const dataOffset = index.ftyp.byteLength + moov.byteLength + 8;
  // Locate stco entry right at end of moov (stco is the last child of stbl -> minf -> mdia -> trak -> moov).
  const moovView = new DataView(moov.buffer);
  moovView.setUint32(moov.byteLength - 4, dataOffset, false);

  const mdat = box('mdat', rawFrames);
  const out = new Uint8Array(index.ftyp.byteLength + moov.byteLength + mdat.byteLength);
  out.set(index.ftyp, 0);
  out.set(moov, index.ftyp.byteLength);
  out.set(mdat, index.ftyp.byteLength + moov.byteLength);
  return out;
}
