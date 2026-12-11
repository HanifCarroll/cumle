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
  seekable: { readonly length: number };
  play(): Promise<void> | void;
  pause(): void;
  setAttribute?(name: string, value: string): void;
  addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: string, listener: () => void): void;
};

export type ClipPlayerOptions = {
  createAudio?: () => AudioLike;
  isIOS?: () => boolean;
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

const NEED_SEEK_TOL = 0.35;
const AT_TARGET_TOL = 1.2;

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

export function createClipPlayer(
  onChange: (activeId: string | null) => void,
  opts?: ClipPlayerOptions,
): ClipPlayer {
  const isIOS = opts?.isIOS ?? defaultIsIOS;
  const createAudio = opts?.createAudio ?? defaultCreateAudio;

  let audio: AudioLike | null = null;
  let loadedEp = 0;
  let warmedStartSec = -1;
  let unlocked = false;
  let active: string | null = null;
  let status: 'loading' | 'playing' | null = null;
  let seq = 0;
  let endSec = 0;
  let guardTimer: ReturnType<typeof setInterval> | null = null;

  const clearGuard = () => {
    if (guardTimer !== null) {
      globalThis.clearInterval(guardTimer);
      guardTimer = null;
    }
  };

  const stop = () => {
    seq++;
    clearGuard();
    if (audio) {
      if (!audio.paused) audio.pause();
      audio.muted = false;
    }
    if (active !== null || status !== null) {
      active = null;
      status = null;
      onChange(null);
    }
  };

  const ensure = (ep: number, startSec: number): AudioLike => {
    if (!audio) {
      audio = createAudio();
      audio.preload = 'auto';
      audio.setAttribute?.('playsinline', '');
      audio.addEventListener('timeupdate', () => {
        if (audio && status === 'playing' && !audio.seeking && audio.currentTime >= endSec) stop();
      });
      audio.addEventListener('ended', stop);
    }
    if (loadedEp !== ep || audio.readyState === 0) {
      loadedEp = ep;
      warmedStartSec = -1;
      audio.src = `/media/audio/${ep}${startSec > 0 ? `#t=${startSec.toFixed(2)}` : ''}`;
    }
    return audio;
  };

  const waitEvent = (el: AudioLike, okEvents: string | string[], mySeq: number, timeoutMs = 8000) =>
    new Promise<boolean>(resolve => {
      const events = Array.isArray(okEvents) ? okEvents : [okEvents];
      let settled = false;
      const timer = globalThis.setTimeout(() => done(false), timeoutMs);
      const cleanup = () => {
        globalThis.clearTimeout(timer);
        for (const ev of events) el.removeEventListener(ev, onOk);
        el.removeEventListener('error', onErr);
      };
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok && seq === mySeq);
      };
      const onOk = () => done(true);
      const onErr = () => done(false);
      for (const ev of events) el.addEventListener(ev, onOk, { once: true });
      el.addEventListener('error', onErr, { once: true });
    });

  const isAtTarget = (el: AudioLike, startSec: number) =>
    startSec <= AT_TARGET_TOL
      ? el.currentTime <= startSec + AT_TARGET_TOL
      : Math.abs(el.currentTime - startSec) <= AT_TARGET_TOL;

  const sleep = (ms: number) => new Promise<void>(resolve => { globalThis.setTimeout(resolve, ms); });

  const seekAndVerify = async (el: AudioLike, startSec: number, mySeq: number): Promise<boolean> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (seq !== mySeq || el.error) return false;
      if (Math.abs(el.currentTime - startSec) <= NEED_SEEK_TOL) return true;
      if (el.seekable && el.seekable.length === 0) {
        const hasRange = await waitEvent(el, ['canplay', 'durationchange', 'progress', 'timeupdate'], mySeq, 1500);
        if (!hasRange && seq !== mySeq) return false;
      }
      if (seq !== mySeq || el.error) return false;
      const seeked = waitEvent(el, 'seeked', mySeq, 4000);
      try {
        el.currentTime = startSec;
      } catch {
        // Retry below if element is not yet seekable.
      }
      const ok = await seeked;
      if (seq !== mySeq || el.error) return false;
      if (isAtTarget(el, startSec)) return true;
      if (!ok && isAtTarget(el, startSec)) return true;

      // iOS WebKit sometimes ignores seeks until an initial muted play() activates the decoder.
      if (el.paused) {
        try {
          await el.play();
        } catch {
          // Ignore and evaluate seq/error on next check.
        }
        if (seq !== mySeq || el.error) return false;
        await sleep(120);
        if (seq !== mySeq) {
          if (!el.paused) el.pause();
          return false;
        }
        if (!el.paused) el.pause();
      }
    }
    return seq === mySeq && !el.error && isAtTarget(el, startSec);
  };

  const warm = (ep: number, startMs: number) => {
    if (isIOS() || active !== null) return;
    const target = Math.max(0, startMs / 1000 - 0.15);
    const sameEp = loadedEp === ep;
    if (sameEp && Math.abs(warmedStartSec - target) < 0.2) return;
    const el = ensure(ep, target);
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
    clearGuard();
    const mySeq = ++seq;
    const startSec = Math.max(0, startMs / 1000 - 0.15);
    endSec = Math.max(startSec + 0.6, endMs / 1000 + 0.45);
    const el = ensure(ep, startSec);

    active = clipId;
    status = 'loading';
    onChange(clipId);

    // Hold muted until verified at startSec so iOS WebKit never leaks 0:00 audio.
    el.muted = true;
    const needsUnlock = !unlocked || el.readyState < 1;

    try {
      if (needsUnlock) {
        // Call play() synchronously inside the user gesture before any await.
        await el.play();
        unlocked = true;
        if (seq !== mySeq) {
          el.pause();
          return;
        }
        if (el.readyState < 1) {
          const ready = await waitEvent(el, ['loadedmetadata', 'canplay'], mySeq, 10000);
          if (!ready || seq !== mySeq) {
            if (seq === mySeq) stop();
            return;
          }
        }
        if (!el.paused) el.pause();
      } else if (!el.paused) {
        el.pause();
      }

      if (Math.abs(el.currentTime - startSec) > NEED_SEEK_TOL) {
        const positioned = await seekAndVerify(el, startSec, mySeq);
        if (!positioned || seq !== mySeq) {
          if (seq === mySeq) stop();
          return;
        }
      }

      el.playbackRate = rate;
      await el.play();
      unlocked = true;
      if (seq !== mySeq) {
        el.pause();
        return;
      }

      // Guard against iOS WebKit resetting currentTime back to 0 when play() begins.
      if (startSec > AT_TARGET_TOL && Math.abs(el.currentTime - startSec) > 1.5) {
        const recovered = await seekAndVerify(el, startSec, mySeq);
        if (!recovered || seq !== mySeq) {
          if (seq === mySeq) stop();
          return;
        }
        if (el.paused) await el.play();
        if (seq !== mySeq) {
          el.pause();
          return;
        }
      }

      el.playbackRate = rate;
      el.muted = false;
      status = 'playing';
      onChange(clipId);

      guardTimer = globalThis.setInterval(() => {
        if (seq !== mySeq) {
          clearGuard();
          return;
        }
        if (el.paused) {
          stop();
          return;
        }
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
