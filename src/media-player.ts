export type MediaMeta = {
  episodes: number[];
  intervalSec: number;
  cols: number;
  rows: number;
  w: number;
  h: number;
};

export type SpriteFrame = {
  url: string;
  bgSize: string;
  bgPos: string;
  timeLabel: string;
};

export type ClipPlayerState = {
  id: string | null;
  status: 'loading' | 'playing' | null;
};

export function pickOcc(
  occ: [number, number, number][],
  media: MediaMeta | null,
  preferredEp?: number,
): [number, number, number] | null {
  if (!occ.length || !media?.episodes?.length) return null;
  const set = new Set(media.episodes);
  if (preferredEp != null) {
    const pref = occ.find(o => o[0] === preferredEp && set.has(o[0]));
    if (pref) return pref;
  }
  return occ.find(o => set.has(o[0])) ?? null;
}

const fmtSec = (sec: number) => {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
};

export function spriteFrame(occ: [number, number, number], media: MediaMeta): SpriteFrame {
  const midSec = Math.max(0, (occ[1] + occ[2]) / 2000);
  const interval = Math.max(1, media.intervalSec || 4);
  const cols = Math.max(1, media.cols || 10);
  const rows = Math.max(1, media.rows || 10);
  const frameIdx = Math.floor(midSec / interval);
  const perSheet = cols * rows;
  const sheet = Math.floor(frameIdx / perSheet) + 1;
  const idx = frameIdx % perSheet;
  const col = idx % cols;
  const row = Math.floor(idx / cols);
  const xPct = cols > 1 ? (col / (cols - 1)) * 100 : 0;
  const yPct = rows > 1 ? (row / (rows - 1)) * 100 : 0;
  return {
    url: `/media/sheet/${occ[0]}/${sheet}`,
    bgSize: `${cols * 100}% ${rows * 100}%`,
    bgPos: `${xPct.toFixed(4)}% ${yPct.toFixed(4)}%`,
    timeLabel: fmtSec(occ[1] / 1000),
  };
}

export type ClipPlayer = {
  warm: (ep: number, startMs: number) => void;
  play: (clipId: string, ep: number, startMs: number, endMs: number, rate?: number) => Promise<void>;
  stop: () => void;
  activeId: () => string | null;
  state: () => ClipPlayerState;
};

export function createClipPlayer(onChange: (activeId: string | null) => void): ClipPlayer {
  let audio: HTMLAudioElement | null = null;
  let loadedEp = 0;
  let warmedStartSec = -1;
  let active: string | null = null;
  let status: 'loading' | 'playing' | null = null;
  let seq = 0;
  let endSec = 0;
  let guardTimer = 0;

  const stop = () => {
    seq++;
    clearInterval(guardTimer);
    guardTimer = 0;
    if (audio && !audio.paused) audio.pause();
    if (active !== null || status !== null) {
      active = null;
      status = null;
      onChange(null);
    }
  };

  const ensure = (ep: number) => {
    if (!audio) {
      audio = new Audio();
      audio.preload = 'auto';
      audio.addEventListener('timeupdate', () => {
        if (audio && status === 'playing' && !audio.seeking && audio.currentTime >= endSec) stop();
      });
      audio.addEventListener('ended', stop);
    }
    if (loadedEp !== ep) {
      loadedEp = ep;
      warmedStartSec = -1;
      audio.src = `/media/audio/${ep}`;
    }
    return audio;
  };

  const waitEvent = (el: HTMLAudioElement, okEvent: string, mySeq: number) =>
    new Promise<boolean>(resolve => {
      const done = (ok: boolean) => {
        el.removeEventListener(okEvent, onOk);
        el.removeEventListener('error', onErr);
        resolve(ok && seq === mySeq);
      };
      const onOk = () => done(true);
      const onErr = () => done(false);
      el.addEventListener(okEvent, onOk, { once: true });
      el.addEventListener('error', onErr, { once: true });
    });

  const warm = (ep: number, startMs: number) => {
    if (active !== null) return;
    const target = Math.max(0, startMs / 1000 - 0.15);
    const sameEp = loadedEp === ep;
    if (sameEp && Math.abs(warmedStartSec - target) < 0.2) return;
    const el = ensure(ep);
    warmedStartSec = target;
    const seekWarm = () => {
      if (active !== null || loadedEp !== ep) return;
      try {
        if (Math.abs(el.currentTime - target) > 0.25) el.currentTime = target;
      } catch { /* ignore */ }
    };
    if (el.readyState >= 1) {
      seekWarm();
    } else {
      el.addEventListener('loadedmetadata', seekWarm, { once: true });
    }
  };

  const play = async (clipId: string, ep: number, startMs: number, endMs: number, rate = 1) => {
    if (active === clipId) {
      stop();
      return;
    }
    clearInterval(guardTimer);
    guardTimer = 0;
    const mySeq = ++seq;
    const el = ensure(ep);
    if (!el.paused) el.pause();

    const startSec = Math.max(0, startMs / 1000 - 0.15);
    endSec = Math.max(startSec + 0.6, endMs / 1000 + 0.45);
    active = clipId;
    status = 'loading';
    onChange(clipId);

    try {
      if (el.readyState < 1) {
        const ok = await waitEvent(el, 'loadedmetadata', mySeq);
        if (!ok) { if (seq === mySeq) stop(); return; }
      }

      if (Math.abs(el.currentTime - startSec) > 0.25) {
        const seekPromise = waitEvent(el, 'seeked', mySeq);
        el.currentTime = startSec;
        const ok = await seekPromise;
        if (!ok) { if (seq === mySeq) stop(); return; }
      }

      if (seq !== mySeq) return;
      el.playbackRate = rate;
      await el.play();
      if (seq !== mySeq) { el.pause(); return; }

      status = 'playing';
      onChange(clipId);
      guardTimer = window.setInterval(() => {
        if (seq !== mySeq) { clearInterval(guardTimer); return; }
        if (el.paused) { stop(); return; }
        if (!el.seeking && el.currentTime >= endSec) stop();
      }, 60);
    } catch {
      if (seq === mySeq) stop();
    }
  };

  return {
    warm,
    play,
    stop,
    activeId: () => active,
    state: () => ({ id: active, status }),
  };
}
