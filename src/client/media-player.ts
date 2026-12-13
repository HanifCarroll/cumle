// Standalone clip audio player with verified-audio selection, speed control, and iOS WebKit unlock handling.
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

export type AudioLike = {
  preload: string;
  src: string;
  muted: boolean;
  paused: boolean;
  seeking: boolean;
  readyState: number;
  currentTime: number;
  playbackRate: number;
  error: unknown;
  play(): Promise<void> | void;
  pause(): void;
  setAttribute?(name: string, value: string): void;
  addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: string, listener: () => void): void;
};

export type ClipPlayerOptions = {
  createAudio?: () => AudioLike;
  isIOS?: () => boolean;
  fetcher?: (url: string) => Promise<unknown>;
};

export type OccTuple = [number, number, number] | [number, number, number, number];

export function isVerifiedOcc(o: OccTuple): boolean {
  return o.length < 4 || o[3] !== 0;
}

export function pickOcc(
  occ: OccTuple[],
  media: MediaMeta | null,
  preferredEp?: number,
): OccTuple | null {
  if (!occ.length || !media?.episodes?.length) return null;
  const set = new Set(media.episodes);
  if (preferredEp != null) {
    const pref = occ.find(o => o[0] === preferredEp && set.has(o[0]) && isVerifiedOcc(o));
    if (pref) return pref;
  }
  return occ.find(o => set.has(o[0]) && isVerifiedOcc(o)) ?? null;
}

const fmtSec = (sec: number) => {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
};

export function spriteFrame(occ: OccTuple, media: MediaMeta): SpriteFrame {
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
  warm: (ep: number, startMs: number, endMs?: number) => void;
  play: (clipId: string, ep: number, startMs: number, endMs: number, rate?: number) => Promise<void>;
  stop: () => void;
  activeId: () => string | null;
  state: () => ClipPlayerState;
};

function defaultIsIOS(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: string; platform?: string; maxTouchPoints?: number } }).navigator;
  if (!nav) return false;
  return /iPad|iPhone|iPod/.test(nav.userAgent ?? '')
    || (nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1);
}

function defaultCreateAudio(): AudioLike {
  const Ctor = (globalThis as { Audio?: new () => AudioLike }).Audio;
  if (!Ctor) throw new Error('Audio constructor unavailable');
  return new Ctor();
}

export function clipUrl(ep: number, startMs: number, endMs: number): string {
  const s = Math.max(0, Math.round(startMs));
  const e = Math.max(s + 300, Math.round(endMs));
  return `/media/clip/${ep}?s=${s}&e=${e}`;
}

export function createClipPlayer(
  onChange: (activeId: string | null) => void,
  opts?: ClipPlayerOptions,
): ClipPlayer {
  const isIOS = opts?.isIOS ?? defaultIsIOS;
  const createAudio = opts?.createAudio ?? defaultCreateAudio;
  const fetcher = opts?.fetcher ?? ((url: string) => globalThis.fetch(url));

  let audio: AudioLike | null = null;
  let loadedUrl = '';
  let lastWarmedUrl = '';
  let active: string | null = null;
  let status: 'loading' | 'playing' | null = null;
  let seq = 0;
  let playingListener: (() => void) | null = null;

  const clearPlayingListener = () => {
    if (audio && playingListener) {
      audio.removeEventListener('playing', playingListener);
      playingListener = null;
    }
  };

  const stop = () => {
    seq++;
    clearPlayingListener();
    if (audio && !audio.paused) audio.pause();
    if (active !== null || status !== null) {
      active = null;
      status = null;
      onChange(null);
    }
  };

  const ensure = (): AudioLike => {
    if (!audio) {
      audio = createAudio();
      audio.preload = 'auto';
      audio.setAttribute?.('playsinline', '');
      audio.addEventListener('ended', stop);
      audio.addEventListener('error', stop);
    }
    return audio;
  };

  const warm = (ep: number, startMs: number, endMs?: number) => {
    if (isIOS() || active !== null || endMs == null) return;
    const url = clipUrl(ep, startMs, endMs);
    if (lastWarmedUrl === url) return;
    lastWarmedUrl = url;
    void Promise.resolve(fetcher(url)).catch(() => { /* best-effort cache warm */ });
  };

  const play = async (clipId: string, ep: number, startMs: number, endMs: number, rate = 1) => {
    if (active === clipId) {
      stop();
      return;
    }
    const mySeq = ++seq;
    clearPlayingListener();
    const el = ensure();
    const url = clipUrl(ep, startMs, endMs);

    if (!el.paused) el.pause();
    if (loadedUrl !== url) {
      loadedUrl = url;
      el.src = url;
    } else {
      try {
        el.currentTime = 0;
      } catch {
        // Ignore if element resets on play().
      }
    }

    active = clipId;
    status = 'loading';
    onChange(clipId);

    el.playbackRate = rate;
    playingListener = () => {
      if (seq === mySeq) el.playbackRate = rate;
    };
    el.addEventListener('playing', playingListener, { once: true });

    try {
      await el.play();
      if (seq !== mySeq) {
        el.pause();
        return;
      }
      el.playbackRate = rate;
      status = 'playing';
      onChange(clipId);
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
