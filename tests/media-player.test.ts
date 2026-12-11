import { describe, expect, it } from 'bun:test';
import { createClipPlayer, type AudioLike } from '../src/media-player';

type ListenerEntry = { fn: () => void; once: boolean };

class MockAudio implements AudioLike {
  preload = '';
  private _src = '';
  private _muted = false;
  paused = true;
  seeking = false;
  readyState = 0;
  private _currentTime = 0;
  playbackRate = 1;
  error: unknown = null;
  seekable = { length: 1 };
  attributes: Record<string, string> = {};

  playCalls = 0;
  playSnapshots: Array<{ call: number; muted: boolean; currentTime: number; src: string }> = [];
  unmuteSnapshots: Array<{ currentTime: number; playbackRate: number }> = [];

  onPlay?: (el: MockAudio, callNumber: number) => Promise<void> | void;
  onSetCurrentTime?: (el: MockAudio, target: number) => void;

  private listeners = new Map<string, ListenerEntry[]>();

  get src() { return this._src; }
  set src(v: string) {
    this._src = v;
    this.readyState = 0;
    this._currentTime = 0;
  }

  get muted() { return this._muted; }
  set muted(v: boolean) {
    if (this._muted && !v && !this.paused) {
      this.unmuteSnapshots.push({ currentTime: this._currentTime, playbackRate: this.playbackRate });
    }
    this._muted = v;
  }

  get currentTime() { return this._currentTime; }
  set currentTime(v: number) {
    if (this.onSetCurrentTime) {
      this.onSetCurrentTime(this, v);
      return;
    }
    this._currentTime = v;
    queueMicrotask(() => this.emit('seeked'));
  }

  setRawCurrentTime(v: number) {
    this._currentTime = v;
  }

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
    this.paused = false;
    this.playSnapshots.push({
      call: this.playCalls,
      muted: this._muted,
      currentTime: this._currentTime,
      src: this._src,
    });
    if (this.onPlay) await this.onPlay(this, this.playCalls);
  }

  pause() {
    this.paused = true;
  }
}

describe('createClipPlayer', () => {
  it('unlocks synchronously inside play(), stays muted at 0:00, seeks to startSec, and unmutes only at target', async () => {
    const mock = new MockAudio();
    mock.onPlay = (el, call) => {
      if (call === 1) {
        // Simulate iOS WebKit ignoring #t= fragment and starting at 0:00 after load.
        el.readyState = 4;
        el.setRawCurrentTime(0);
      }
    };

    const states: Array<string | null> = [];
    const player = createClipPlayer(id => states.push(id), {
      createAudio: () => mock,
      isIOS: () => true,
    });

    const p = player.play('clip-1', 35, 3_525_150, 3_528_000, 1);
    // Must invoke play() synchronously in the tap gesture before awaiting anything.
    expect(mock.playCalls).toBe(1);
    expect(mock.muted).toBe(true);
    expect(mock.attributes.playsinline).toBe('');
    expect(mock.src).toContain('/media/audio/35#t=3525.');

    await p;

    expect(mock.playSnapshots.every(s => s.muted === true)).toBe(true);
    expect(mock.unmuteSnapshots).toEqual([{ currentTime: 3525, playbackRate: 1 }]);
    expect(mock.muted).toBe(false);
    expect(mock.currentTime).toBeCloseTo(3525, 1);
    expect(player.state()).toEqual({ id: 'clip-1', status: 'playing' });
    player.stop();
  });

  it('recovers while still muted if iOS resets currentTime to 0 on post-seek play()', async () => {
    const mock = new MockAudio();
    mock.onPlay = (el, call) => {
      el.readyState = 4;
      if (call === 1) {
        el.setRawCurrentTime(0);
      } else if (call === 2) {
        // Simulate iOS WebKit resetting currentTime back to 0 when post-seek play() starts.
        el.setRawCurrentTime(0);
      }
    };

    const player = createClipPlayer(() => {}, {
      createAudio: () => mock,
      isIOS: () => true,
    });

    await player.play('clip-2', 17, 1_200_150, 1_203_000, 0.8);

    expect(mock.unmuteSnapshots).toHaveLength(1);
    expect(mock.unmuteSnapshots[0].currentTime).toBeCloseTo(1200, 1);
    expect(mock.unmuteSnapshots[0].playbackRate).toBe(0.8);
    expect(mock.muted).toBe(false);
    player.stop();
  });

  it('stops cleanly and never unmutes at 0:00 when seeking stays clamped at zero', async () => {
    const mock = new MockAudio();
    mock.onPlay = el => {
      el.readyState = 4;
      el.setRawCurrentTime(0);
    };
    mock.onSetCurrentTime = el => {
      el.setRawCurrentTime(0);
      queueMicrotask(() => el.emit('seeked'));
    };

    const player = createClipPlayer(() => {}, {
      createAudio: () => mock,
      isIOS: () => true,
    });

    await player.play('clip-stuck', 1, 1_200_150, 1_203_000, 1);

    expect(mock.unmuteSnapshots).toEqual([]);
    expect(player.state()).toEqual({ id: null, status: null });
    expect(mock.paused).toBe(true);
  });

  it('skips warm() on iOS WebKit', () => {
    let created = 0;
    const player = createClipPlayer(() => {}, {
      createAudio: () => {
        created++;
        return new MockAudio();
      },
      isIOS: () => true,
    });

    player.warm(35, 3_525_000);
    expect(created).toBe(0);
  });

  it('applies 0.8x speed on desktop and stops at endSec on timeupdate', async () => {
    const mock = new MockAudio();
    mock.readyState = 4;
    mock.onPlay = el => {
      el.readyState = 4;
    };

    const player = createClipPlayer(() => {}, {
      createAudio: () => mock,
      isIOS: () => false,
    });

    await player.play('clip-slow', 23, 100_150, 102_000, 0.8);
    expect(mock.playbackRate).toBe(0.8);
    expect(mock.muted).toBe(false);
    expect(player.state()).toEqual({ id: 'clip-slow', status: 'playing' });

    mock.setRawCurrentTime(102.5);
    mock.emit('timeupdate');
    expect(player.state()).toEqual({ id: null, status: null });
    expect(mock.paused).toBe(true);
  });
});
