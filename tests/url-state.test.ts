import { describe, expect, it } from 'bun:test';
import { hasUrlAppParams, parseUrlState, serializeUrlState, type FilterState, type UrlAppState } from '../src/client/url-state';

const DEFAULTS: FilterState = {
  levels: ['A1', 'A2'],
  types: ['statement', 'question', 'imperative', 'exclamation', 'interjection'],
  ep: '',
  len: '',
  tag: '',
  watchedOnly: false,
  watchedMax: 63,
  sort: 'smart',
  autoplay: false,
};

describe('url-state', () => {
  it('detects presence of app params and serializes defaults to empty string', () => {
    expect(hasUrlAppParams('')).toBe(false);
    expect(hasUrlAppParams('?foo=bar')).toBe(false);
    expect(hasUrlAppParams('?tag=cant-eme')).toBe(true);

    const defState: UrlAppState = {
      view: 'cards',
      filters: structuredClone(DEFAULTS),
      xray: false,
      prepEp: null,
      readerEp: null,
      readerGloss: 'unknown',
      lesson: null,
    };
    expect(serializeUrlState(defState, DEFAULTS)).toBe('');
  });

  it('round-trips filtered cards state cleanly', () => {
    const state: UrlAppState = {
      view: 'cards',
      filters: { ...DEFAULTS, tag: 'cant-eme', len: 'medium', levels: ['A2', 'B1'], watchedOnly: true, watchedMax: 42, sort: 'shuffle' },
      xray: true,
      prepEp: null,
      readerEp: null,
      readerGloss: 'unknown',
      lesson: null,
    };
    const qs = serializeUrlState(state, DEFAULTS);
    expect(qs).toBe('?tag=cant-eme&len=medium&levels=A2%2CB1&watched=42&sort=shuffle&xray=1');
    const parsed = parseUrlState(qs, DEFAULTS);
    expect(parsed).toEqual(state);
  });

  it('round-trips episodes, prep, and lessons states and ignores invalid params', () => {
    const epState: UrlAppState = {
      view: 'episodes',
      filters: structuredClone(DEFAULTS),
      xray: true,
      prepEp: null,
      readerEp: 64,
      readerGloss: 'all',
      lesson: null,
    };
    const epQs = serializeUrlState(epState, DEFAULTS);
    expect(parseUrlState(epQs, DEFAULTS)).toEqual(epState);

    const lessonState: UrlAppState = {
      view: 'lessons',
      filters: structuredClone(DEFAULTS),
      xray: false,
      prepEp: null,
      readerEp: null,
      readerGloss: 'unknown',
      lesson: 'when-ince',
    };
    expect(parseUrlState(serializeUrlState(lessonState, DEFAULTS), DEFAULTS)).toEqual(lessonState);

    const bad = parseUrlState('?view=nope&tag=bad&len=huge&ep=999&watched=0', DEFAULTS);
    expect(bad.view).toBe('cards');
    expect(bad.filters.tag).toBe('');
    expect(bad.filters.len).toBe('');
    expect(bad.filters.ep).toBe('');
    expect(bad.filters.watchedOnly).toBe(false);
  });
});
