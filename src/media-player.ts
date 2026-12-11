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
  play: (clipId: string, ep: number, startMs: number, endMs: number, rate?: number) => Promise<void>;
  stop: () => void;
  activeId: () => string | null;
};

export function createClipPlayer(onChange: (activeId: string | null) => void): ClipPlayer {
  let audio: HTMLAudioElement | null = null;
  let loadedEp = 0;
  let active: string | null = null;
  let endSec = 0;
  let timer = 0;

  const stop = () => {
    clearTimeout(timer);
    if (audio && !audio.paused) audio.pause();
    if (active !== null) {
      active = null;
      onChange(null);
    }
  };

  const ensure = (ep: number) => {
    if (!audio) {
      audio = new Audio();
      audio.preload = 'metadata';
      audio.addEventListener('timeupdate', () => {
        if (audio && active && audio.currentTime >= endSec) stop();
      });
      audio.addEventListener('ended', stop);
    }
    if (loadedEp !== ep) {
      loadedEp = ep;
      audio.src = `/media/audio/${ep}`;
    }
    return audio;
  };

  const play = async (clipId: string, ep: number, startMs: number, endMs: number, rate = 1) => {
    if (active === clipId) {
      stop();
      return;
    }
    clearTimeout(timer);
    const el = ensure(ep);
    const startSec = Math.max(0, startMs / 1000 - 0.12);
    endSec = Math.max(startSec + 0.5, endMs / 1000 + 0.28);
    active = clipId;
    onChange(clipId);

    const seekAndPlay = async () => {
      try {
        el.playbackRate = rate;
        el.currentTime = startSec;
        await el.play();
        const durMs = Math.max(700, ((endSec - startSec) / rate) * 1000 + 250);
        clearTimeout(timer);
        timer = window.setTimeout(stop, durMs);
      } catch {
        stop();
      }
    };

    if (el.readyState >= 1) {
      await seekAndPlay();
    } else {
      await new Promise<void>(resolve => {
        const done = () => {
          el.removeEventListener('loadedmetadata', done);
          el.removeEventListener('error', done);
          resolve();
        };
        el.addEventListener('loadedmetadata', done, { once: true });
        el.addEventListener('error', done, { once: true });
      });
      if (active === clipId) await seekAndPlay();
    }
  };

  return {
    play,
    stop,
    activeId: () => active,
  };
}
