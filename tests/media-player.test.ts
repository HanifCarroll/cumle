import { describe, expect, it } from 'bun:test';
import { clipUrl, createClipPlayer, isVerifiedOcc, pickOcc, type AudioLike } from '../src/client/media-player';

type ListenerEntry = { fn: () => void; once: boolean };

class MockAudio implements AudioLike {
  preload = '';
  src = '';
  muted = false;
  paused = true;
  seeking = false;
  readyState = 4;
  currentTime = 0;
  playbackRate = 1;
  error: unknown = null;
  attributes: Record<string, string> = {};

  playCalls = 0;
  srcHistory: string[] = [];
  onPlay?: (el: MockAudio) => Promise<void> | void;

  private listeners = new Map<string, ListenerEntry[]>();

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }

  addEventListener(type: string, listener: () => void, options?: { once?: boolean }) {
    const arr = this.listeners.get(type) ?? [];
    arr.push({ fn: listener, once: Boolean(options?.once) });
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, listener: () => void) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    this.listeners.set(type, arr.filter(e => e.fn !== listener));
  }

  emit(type: string) {
    const arr = this.listeners.get(type);
    if (!arr?.length) return;
    const snapshot = [...arr];
    this.listeners.set(type, arr.filter(e => !e.once));
    for (const entry of snapshot) entry.fn();
  }

  async play() {
    this.playCalls++;
    this.srcHistory.push(this.src);
    this.paused = false;
    if (this.onPlay) await this.onPlay(this);
  }

  pause() {
    this.paused = true;
  }
}

describe('createClipPlayer', () => {
  it('calls play() synchronously on standalone /media/clip URL with muted=false', async () => {
    const mock = new MockAudio();
    const states: Array<string | null> = [];
    const player = createClipPlayer(id => states.push(id), {
      createAudio: () => mock,
      isIOS: () => true,
    });

    const p = player.play('clip-1', 23, 4_356_500, 4_358_940, 1);
    expect(mock.playCalls).toBe(1);
    expect(mock.muted).toBe(false);
    expect(mock.attributes.playsinline).toBe('');
    expect(mock.src).toBe('/media/clip/23?s=4356500&e=4358940');

    await p;
    expect(player.state()).toEqual({ id: 'clip-1', status: 'playing' });

    mock.emit('ended');
    expect(player.state()).toEqual({ id: null, status: null });
  });

  it('enforces 0.8x playbackRate before and after playing event', async () => {
    const mock = new MockAudio();
    mock.onPlay = el => {
      // Simulate iOS resetting playbackRate back to 1 right before emitting playing.
      el.playbackRate = 1;
      el.emit('playing');
    };

    const player = createClipPlayer(() => {}, {
      createAudio: () => mock,
      isIOS: () => true,
    });

    await player.play('clip-slow', 23, 100_150, 102_000, 0.8);
    expect(mock.playbackRate).toBe(0.8);
    expect(player.state()).toEqual({ id: 'clip-slow', status: 'playing' });
    player.stop();
  });

  it('reuses loaded clip URL on replay / speed toggle and resets currentTime to 0', async () => {
    const mock = new MockAudio();
    const player = createClipPlayer(() => {}, {
      createAudio: () => mock,
      isIOS: () => false,
    });

    await player.play('c-fast', 17, 10_000, 12_500, 1);
    mock.currentTime = 2.1;
    await player.play('c-slow', 17, 10_000, 12_500, 0.8);

    expect(mock.playCalls).toBe(2);
    expect(mock.srcHistory).toEqual([
      clipUrl(17, 10_000, 12_500),
      clipUrl(17, 10_000, 12_500),
    ]);
    expect(mock.currentTime).toBe(0);
    expect(mock.playbackRate).toBe(0.8);

    // Tapping the active clip stops playback.
    await player.play('c-slow', 17, 10_000, 12_500, 0.8);
    expect(player.state()).toEqual({ id: null, status: null });
    expect(mock.paused).toBe(true);
  });

  it('skips warm() on iOS WebKit and prefetches clip URL on desktop', () => {
    const fetched: string[] = [];
    const iosPlayer = createClipPlayer(() => {}, {
      createAudio: () => new MockAudio(),
      isIOS: () => true,
      fetcher: async url => { fetched.push(url); },
    });
    iosPlayer.warm(23, 4_356_500, 4_358_940);
    expect(fetched).toEqual([]);

    const desktopPlayer = createClipPlayer(() => {}, {
      createAudio: () => new MockAudio(),
      isIOS: () => false,
      fetcher: async url => { fetched.push(url); },
    });
    desktopPlayer.warm(23, 4_356_500, 4_358_940);
    desktopPlayer.warm(23, 4_356_500, 4_358_940);
    expect(fetched).toEqual(['/media/clip/23?s=4356500&e=4358940']);
  });
});

describe('pickOcc and verified audio gating', () => {
  const media = { episodes: [5, 10, 39], intervalSec: 4, cols: 10, rows: 10, w: 320, h: 180 };

  it('skips unverified (q=0) occurrences and selects verified ones', () => {
    expect(isVerifiedOcc([5, 1000, 2000, 0])).toBe(false);
    expect(isVerifiedOcc([39, 1000, 2000, 62])).toBe(true);
    expect(isVerifiedOcc([10, 1000, 2000])).toBe(true);

    expect(pickOcc([[5, 1000, 2000, 0], [39, 4000, 4600, 62]], media, 5)).toEqual([39, 4000, 4600, 62]);
    expect(pickOcc([[5, 1000, 2000, 0], [10, 2000, 2800, 0]], media)).toBeNull();
    expect(pickOcc([[39, 4000, 4600, 62], [10, 2000, 2800, 80]], media, 10)).toEqual([10, 2000, 2800, 80]);
  });
});
