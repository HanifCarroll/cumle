import { describe, expect, it } from 'bun:test';
import {
  buildMp4Clip,
  computeFrameWindow,
  parseMp4AudioIndex,
  parseMp4Header,
} from '../src/worker/mp4-clip';

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  let bodyLen = 0;
  for (const p of parts) bodyLen += p.byteLength;
  const out = new Uint8Array(8 + bodyLen);
  new DataView(out.buffer).setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let pos = 8;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

export function buildSyntheticM4a(frameCount = 240, spf = 1024, timescale = 24000) {
  const ftyp = makeBox('ftyp', new Uint8Array([0x4d, 0x34, 0x41, 0x20, 0, 0, 2, 0, 0x4d, 0x34, 0x41, 0x20]));
  const stsd = makeBox('stsd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 16, 0x6d, 0x70, 0x34, 0x61, 0, 0, 0, 0, 0, 0, 0, 1]));

  const mdhdBody = new Uint8Array(24);
  const mdhdView = new DataView(mdhdBody.buffer);
  mdhdView.setUint32(12, timescale, false);
  mdhdView.setUint32(16, frameCount * spf, false);

  const elstBody = new Uint8Array(20);
  const elstView = new DataView(elstBody.buffer);
  elstView.setUint32(4, 1, false);
  elstView.setUint32(8, frameCount * 42, false);
  elstView.setInt32(12, 1024, false); // priming sample offset = 1024

  const sttsBody = new Uint8Array(16);
  const sttsView = new DataView(sttsBody.buffer);
  sttsView.setUint32(4, 1, false);
  sttsView.setUint32(8, frameCount, false);
  sttsView.setUint32(12, spf, false);

  const perChunk = 12;
  const chunkCount = Math.ceil(frameCount / perChunk);
  const stscEntries: number[] = [];
  for (let c = 0; c < chunkCount; c++) {
    const count = Math.min(perChunk, frameCount - c * perChunk);
    if (c === 0 || count !== perChunk) stscEntries.push(c + 1, count, 1);
  }
  const stscBody = new Uint8Array(8 + (stscEntries.length / 3) * 12);
  const stscView = new DataView(stscBody.buffer);
  stscView.setUint32(4, stscEntries.length / 3, false);
  for (let i = 0; i < stscEntries.length; i++) stscView.setUint32(8 + i * 4, stscEntries[i], false);

  const frameSizes = new Uint32Array(frameCount);
  const framePayloads: Uint8Array[] = [];
  let totalRaw = 0;
  for (let i = 0; i < frameCount; i++) {
    const len = 32 + (i % 19);
    frameSizes[i] = len;
    const payload = new Uint8Array(len);
    payload.fill((i + 17) & 0xff);
    payload[0] = (i >> 8) & 0xff;
    payload[1] = i & 0xff;
    framePayloads.push(payload);
    totalRaw += len;
  }

  const stszBody = new Uint8Array(12 + frameCount * 4);
  const stszView = new DataView(stszBody.buffer);
  stszView.setUint32(8, frameCount, false);
  for (let i = 0; i < frameCount; i++) stszView.setUint32(12 + i * 4, frameSizes[i], false);

  const stcoBody = new Uint8Array(8 + chunkCount * 4);
  new DataView(stcoBody.buffer).setUint32(4, chunkCount, false);

  const hdlrBody = new Uint8Array(32);
  hdlrBody.set([0x73, 0x6f, 0x75, 0x6e], 8); // 'soun'

  const stbl = makeBox('stbl', stsd, makeBox('stts', sttsBody), makeBox('stsc', stscBody), makeBox('stsz', stszBody), makeBox('stco', stcoBody));
  const minf = makeBox('minf', makeBox('smhd', new Uint8Array(8)), makeBox('dinf', makeBox('dref', new Uint8Array(8))), stbl);
  const mdia = makeBox('mdia', makeBox('mdhd', mdhdBody), makeBox('hdlr', hdlrBody), minf);
  const edts = makeBox('edts', makeBox('elst', elstBody));
  const trak = makeBox('trak', makeBox('tkhd', new Uint8Array(84)), edts, mdia);
  const moov = makeBox('moov', makeBox('mvhd', new Uint8Array(100)), trak);

  // Fill chunk offsets pointing into mdat payload
  const mdatDataStart = ftyp.byteLength + moov.byteLength + 8;
  const stcoWriteBase = moov.byteLength - chunkCount * 4;
  const moovView = new DataView(moov.buffer);
  let cursor = mdatDataStart;
  let fIdx = 0;
  for (let c = 0; c < chunkCount; c++) {
    moovView.setUint32(stcoWriteBase + c * 4, cursor, false);
    const n = Math.min(perChunk, frameCount - fIdx);
    for (let k = 0; k < n; k++) cursor += frameSizes[fIdx++];
  }

  const mdatBody = new Uint8Array(totalRaw);
  let p = 0;
  for (const fp of framePayloads) {
    mdatBody.set(fp, p);
    p += fp.byteLength;
  }
  const mdat = makeBox('mdat', mdatBody);

  const full = new Uint8Array(ftyp.byteLength + moov.byteLength + mdat.byteLength);
  full.set(ftyp, 0);
  full.set(moov, ftyp.byteLength);
  full.set(mdat, ftyp.byteLength + moov.byteLength);
  return { full, framePayloads };
}

describe('mp4-clip', () => {
  it('parses headers, computes exact frame windows, and builds valid round-trippable faststart clips', () => {
    const { full, framePayloads } = buildSyntheticM4a(240);
    const hdr = parseMp4Header(full);
    expect(hdr).not.toBeNull();
    expect(hdr!.moovStart).toBe(hdr!.ftypEnd);
    expect(hdr!.moovEnd).toBeLessThan(full.byteLength);

    const index = parseMp4AudioIndex(full.subarray(0, hdr!.moovEnd));
    expect(index.timescale).toBe(24000);
    expect(index.mediaTime).toBe(1024);
    expect(index.samplesPerFrame).toBe(1024);
    expect(index.frameSizes).toHaveLength(240);

    const win = computeFrameWindow(index, 2000, 4500);
    expect(win.firstFrame).toBeGreaterThan(30);
    expect(win.lastFrame).toBeLessThan(130);

    const rawSlice = full.subarray(win.byteStart, win.byteEnd);
    const clip = buildMp4Clip(index, win.firstFrame, win.lastFrame, rawSlice);
    expect(clip.byteLength).toBeLessThan(8000);

    // Output clip itself parses cleanly and preserves exact per-frame payloads
    const clipHdr = parseMp4Header(clip);
    expect(clipHdr).not.toBeNull();
    expect(clipHdr!.moovEnd).toBeLessThan(clip.byteLength);
    const clipIdx = parseMp4AudioIndex(clip);
    const expectedCount = win.lastFrame - win.firstFrame + 1;
    expect(clipIdx.frameSizes).toHaveLength(expectedCount);
    for (let i = 0; i < expectedCount; i++) {
      const off = clipIdx.frameOffsets[i];
      const sz = clipIdx.frameSizes[i];
      expect(clip.subarray(off, off + sz)).toEqual(framePayloads[win.firstFrame + i]);
    }
  });
});
