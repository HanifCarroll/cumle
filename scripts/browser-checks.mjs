// Browser checks for the study UI against the local dev server: retried answers, live filters, finished decks, an obsolete
// response arriving late, and two tabs. Playwright is deliberately not a dependency of this repo, so copy this file into a
// folder that has playwright-core and run it there (imports resolve from the file's own folder):
//   bun run dev                                   (in this repo, with the local reviews table empty)
//   cp scripts/browser-checks.mjs <folder>/ && cd <folder> && CHROMIUM=/path/to/chrome-headless-shell bun browser-checks.mjs
// It writes reviews to the local D1; delete them afterwards (DELETE FROM reviews).
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const exe = process.env.CHROMIUM;
const URL_ = 'http://localhost:8787/';
const b = await chromium.launch({ executablePath: exe });
const errors = [];
const page = async (ctx, filters) => {
  const p = await ctx.newPage();
  p.on('pageerror', e => errors.push(String(e)));
  if (filters) await p.addInitScript(f => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('cumle.filters', f); sessionStorage.setItem('seeded', '1'); } }, JSON.stringify(filters));
  return p;
};
const answers = p => p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('cumle.answer.')).sort());
const know = async p => { await p.keyboard.press('Space'); await p.keyboard.press('Space'); await p.keyboard.press('2'); };
const ready = p => p.waitForFunction(() => document.querySelector('.tr') && !document.getElementById('card').classList.contains('stale'));

// --- A: retry after a failed save, applied once; a filter change keeps the unsent answer; rapid changes make few requests.
{
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } }), p = await page(ctx);
  let reviewCalls = 0, fail = 2, cardCalls = 0; const bodies = [], results = [];
  await p.route('**/api/review', async r => { reviewCalls++; bodies.push(r.request().postDataJSON()); if (fail-- > 0) return r.abort(); const res = await r.fetch(); results.push(await res.json()); r.fulfill({ response: res }); });
  p.on('request', r => { if (r.url().includes('/api/cards')) cardCalls++; });
  await p.goto(URL_); await p.waitForSelector('.tr');
  const firstText = await p.textContent('.tr');
  await p.keyboard.press('Space'); assert.ok(await p.locator('.gloss').count() > 0, 'word meanings show after the first reveal'); assert.equal(await p.locator('.english').count(), 0);
  await p.keyboard.press('Space'); assert.equal(await p.locator('.english').count(), 1);
  await p.keyboard.press('2');
  assert.notEqual(await p.textContent('.tr'), firstText, 'next card shows at once');
  await p.waitForFunction(() => document.getElementById('sync').textContent.includes('Not saved yet'));
  assert.equal((await answers(p)).length, 1);
  await p.click('.pill:has(input[value=B1])'); await p.click('.pill:has(input[value=A1])'); await p.click('.pill:has(input[value=A2])');
  await p.waitForFunction(() => document.getElementById('sync').textContent === '', null, { timeout: 15000 });
  assert.equal(reviewCalls, 3); assert.deepEqual(bodies[0], bodies[2]); assert.equal(bodies[0].seen, 0); assert.equal(results[0].applied, true);
  assert.deepEqual(await answers(p), []);
  await p.waitForFunction(() => !document.getElementById('card').classList.contains('stale') && document.querySelector('.badge')?.textContent === 'B1');
  const before = cardCalls;
  for (const v of ['A1', 'A2', 'B2', 'C1']) await p.click(`.pill:has(input[value=${v}])`);
  await p.waitForTimeout(600);
  assert.ok(cardCalls - before <= 2, `4 rapid changes made ${cardCalls - before} card requests`);
  assert.match(await p.textContent('#match'), /sentences match/);
  await p.click('#filters-reset'); await ready(p);
  assert.equal(await p.locator('#filters-reset').isHidden(), true);
  await p.reload(); await p.waitForSelector('.tr');
  assert.notEqual(await p.textContent('.tr'), firstText, 'an answered card is not offered again');
  await ctx.close(); console.log('A ok: retry, filters, coalescing');
}

// --- 1a: finishing a deck of one card shows the empty state with "Check again", not "Loading…".
{
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await page(ctx, { levels: ['C2'], types: ['interjection'], ep: '', len: 'short' });
  await p.goto(URL_); await p.waitForSelector('.tr');
  assert.match(await p.textContent('#match'), /^1 sentence matches/);
  await know(p);
  await p.waitForSelector('[data-act=retry]', { timeout: 5000 });
  assert.match(await p.textContent('.note'), /answered every card/);
  await p.click('[data-act=retry]'); await p.waitForTimeout(500);
  assert.equal(await p.locator('[data-act=retry]').count(), 1, 'Check again returns to the empty state');
  await ctx.close(); console.log('1a ok: small deck finishes');
}

// --- 1b: a page of cards discarded because their answers are still unsent is not "nothing left".
{
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  // (i) three matching cards, all answered but unsaved, then a reload: wait, and show the empty state once they are saved.
  const p = await page(ctx, { levels: ['C2'], types: ['imperative'], ep: '', len: 'short' });
  let hold = true;
  await p.route('**/api/review', r => (hold ? r.abort() : r.continue()));
  await p.goto(URL_); await p.waitForSelector('.tr');
  const seen = [];
  for (let i = 0; i < 3; i++) { seen.push(await p.textContent('.tr')); await know(p); await p.waitForTimeout(100); }
  assert.equal((await answers(p)).length, 3);
  await p.reload(); await p.waitForTimeout(700);
  assert.equal(await p.locator('.tr').count(), 0, 'cards with unsent answers are not shown again');
  assert.equal(await p.locator('[data-act=retry]').count(), 0, 'and the deck is not called finished while they are unsent');
  hold = false;
  await p.waitForSelector('[data-act=retry]', { timeout: 15000 });
  assert.deepEqual(await answers(p), []);
  await p.close();
  // (ii) a whole first page (20 cards) answered but unsaved: the next page is fetched instead of stopping.
  const q = await page(ctx, { levels: ['B2'], types: ['exclamation'], ep: '', len: 'medium' });
  await q.route('**/api/review', r => r.abort());
  await q.goto(URL_); await q.waitForSelector('.tr');
  const done = new Set();
  for (let i = 0; i < 20; i++) { done.add(await q.textContent('.tr')); await know(q); await q.waitForSelector('.tr'); }
  assert.equal((await answers(q)).length, 20);
  await q.reload(); await q.waitForSelector('.tr', { timeout: 5000 });
  assert.ok(!done.has(await q.textContent('.tr')), 'the first card after reload is one that was not answered');
  await q.unroute('**/api/review'); await q.reload(); await q.waitForFunction(() => !Object.keys(localStorage).some(k => k.startsWith('cumle.answer.')), null, { timeout: 30000 });
  await ctx.close(); console.log('1b ok: discarded pages');
}

// --- 2: episode 7's response arrives after the change to episode 8 and before episode 8's request.
{
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } }), p = await page(ctx);
  await p.goto(URL_); await p.waitForSelector('.tr');
  await p.keyboard.press('Space'); await p.keyboard.press('Space');   // the old card is fully revealed, so 1 and 2 would answer it
  let release, reviews = 0; const order = [];
  const held = new Promise(r => { release = r; });
  await p.route('**/api/cards*', async r => {
    const ep = new URL(r.request().url()).searchParams.get('ep');
    order.push(`request ep=${ep}`);
    if (ep !== '7') return r.continue();
    const res = await r.fetch(); await held; order.push('response ep=7');
    await r.fulfill({ response: res }).catch(() => order.push('ep=7 was aborted'));
  });
  p.on('request', r => { if (r.url().includes('/api/review')) reviews++; });
  await p.evaluate(() => { window.__eps = []; new MutationObserver(() => { const m = document.querySelector('.meta')?.textContent ?? ''; const e = m.match(/Episode (\d+)/)?.[1]; if (e && !document.getElementById('card').classList.contains('stale')) window.__eps.push(e); }).observe(document.getElementById('card'), { childList: true, subtree: true, attributes: true }); });
  await p.selectOption('#ep', '7'); await p.waitForTimeout(40);
  await p.selectOption('#ep', '8');
  assert.equal(await p.evaluate(() => document.getElementById('card').classList.contains('stale')), true);
  await p.keyboard.press('2'); await p.keyboard.press('1');           // the dimmed old card takes no answer
  release(); await p.waitForTimeout(20);
  assert.equal(await p.textContent('#match'), 'Counting…', 'the episode 7 response does not overwrite the count');
  await ready(p);
  assert.match(await p.textContent('.meta'), /Episode 8 /);
  assert.deepEqual(await p.evaluate(() => [...new Set(window.__eps)]), ['8'], 'only episode 8 cards were ever shown as current');
  assert.equal(reviews, 0, 'no answer was sent for the obsolete card');
  assert.ok(order.indexOf('response ep=7') < order.indexOf('request ep=8'), order.join(', '));
  await ctx.close(); console.log('2 ok: obsolete response ignored;', order.join(', '));
}

// --- 3: two tabs; one tab's acknowledgement does not erase the other's unsent answer. A storage failure keeps the card.
{
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  // Tab B studies other filters, so it answers a different card (the same card and version would rightly share one entry).
  const A = await page(ctx), B = await page(ctx, { levels: ['B1'], types: ['question'], ep: '', len: '' });
  await A.route('**/api/review', r => r.abort());
  await A.goto(URL_); await A.waitForSelector('.tr'); await B.goto(URL_); await B.waitForSelector('.tr');
  await know(A); await A.waitForFunction(() => document.getElementById('sync').textContent.includes('Not saved yet'));
  const mine = await answers(A); assert.equal(mine.length, 1);
  await B.keyboard.press('Space'); await B.keyboard.press('Space');
  const [saved] = await Promise.all([B.waitForResponse('**/api/review'), B.keyboard.press('2')]);
  assert.equal(saved.status(), 200); await B.waitForTimeout(100);
  await B.waitForFunction(() => document.getElementById('sync').textContent === '');
  assert.deepEqual(await answers(B), mine, "tab A's unsent answer is still stored after tab B's save");
  await A.close();
  const C = await page(ctx);
  const [resent] = await Promise.all([C.waitForResponse('**/api/review'), C.goto(URL_)]);
  assert.equal((await resent.json()).applied, true, 'a new tab sends the answer the closed tab left behind');
  await C.waitForFunction(() => !Object.keys(localStorage).some(k => k.startsWith('cumle.answer.')));
  await ctx.close();

  const ctx2 = await b.newContext({ viewport: { width: 1440, height: 900 } }), p = await page(ctx2);
  await p.addInitScript(() => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k.startsWith('cumle.answer.')) throw new Error('QuotaExceededError'); return set.call(this, k, v); }; });
  let let_ = null; const gate = new Promise(r => { let_ = r; });
  await p.route('**/api/review', async r => { await gate; r.continue(); });
  await p.goto(URL_); await p.waitForSelector('.tr');
  // The sentence without its glosses, which appear after the first reveal.
  const tr = () => p.evaluate(() => [...document.querySelectorAll('.tok')].map(e => e.textContent).join(' '));
  const text = await tr();
  await know(p); await p.waitForTimeout(150);
  assert.equal(await tr(), text, 'the card stays while its answer is neither stored nor saved');
  assert.match(await p.textContent('.actions'), /Saving your answer/);
  await p.keyboard.press('2'); let_();
  await p.waitForFunction(t => document.querySelector('.tok') && [...document.querySelectorAll('.tok')].map(e => e.textContent).join(' ') !== t, text);
  await ctx2.close(); console.log('3 ok: two tabs, storage failure');
}
assert.deepEqual(errors, []);
console.log('e2e ok');
await b.close();
