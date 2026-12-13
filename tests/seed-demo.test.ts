import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Miniflare } from 'miniflare';
import app from '../src/index';
import { explain } from '../src/shared/parts';
import { applyMigrations, DEMO_CARDS, seedDemoDatabase } from '../scripts/seed-demo';

let mf: Miniflare;
let db: D1Database;
const assets = { fetch: async () => new Response('shell', { headers: { 'Content-Type': 'text/html' } }) } as unknown as Fetcher;

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response("")}}',
    compatibilityDate: '2026-07-30',
    d1Databases: ['DB'],
  });
  db = (await mf.getD1Database('DB')) as unknown as D1Database;
  await applyMigrations(db);
  await seedDemoDatabase(db);
});

afterAll(() => mf.dispose());

describe('synthetic demo seed', () => {
  it('populates meta, cards, episode reader, prep, and sprints cleanly', async () => {
    const env = { DB: db, ASSETS: assets, DEV_ALLOW_INSECURE: 'true' };
    const get = (path: string) => app.request('http://localhost' + path, {}, env);

    const metaRes = await get('/api/meta');
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as { total: number; episodes: [number, number][]; levels: Record<string, number> };
    expect(meta.total).toBe(DEMO_CARDS.length);
    expect(meta.episodes).toEqual([[1, 12], [2, 7]]);
    expect(meta.levels.A1).toBeGreaterThan(0);

    const cardsRes = await get('/api/cards?levels=A1,A2&sort=smart');
    expect(cardsRes.status).toBe(200);
    const cards = (await cardsRes.json()) as { cards: { tr: string; breakdown: { w: string; base?: string; parts?: string }[] }[] };
    expect(cards.cards.length).toBeGreaterThan(0);
    for (const c of cards.cards) {
      expect(Array.isArray(c.breakdown)).toBe(true);
      for (const entry of c.breakdown) {
        if (entry.parts) {
          const parsed = explain(entry.w, entry.base ?? '', entry.parts);
          expect(parsed.text.length > 0 || parsed.split !== null).toBe(true);
        }
      }
    }

    const epRes = await get('/api/episode/1');
    expect(epRes.status).toBe(200);
    const ep = (await epRes.json()) as { total: number; lines: unknown[] };
    expect(ep.total).toBe(12);
    expect(ep.lines).toHaveLength(12);

    const prepRes = await get('/api/episode/1/prep');
    expect(prepRes.status).toBe(200);
    const prep = (await prepRes.json()) as { totalLines: number; cards: unknown[] };
    expect(prep.totalLines).toBe(12);
    expect(prep.cards.length).toBeGreaterThan(0);

    const sprintRes = await get('/api/sprint?mode=mixed');
    expect(sprintRes.status).toBe(200);
    const sprint = (await sprintRes.json()) as { questions: unknown[] };
    expect(sprint.questions.length).toBeGreaterThan(0);
  });
});
