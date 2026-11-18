# Cümle

Sentence flashcards for Turkish, built from the subtitles of *Leyla ile Mecnun*. Hanif is an A1 beginner and studies on his phone and on his laptop in a full-width browser.

Live at `https://cumle.hanifcarroll.com` behind Cloudflare Access. Sibling of Tekrar, which drills words; Cümle drills whole sentences.

## Decisions

These were made without Hanif (2026-11-13). Change them here first.

1. **Sentences are the unit.** Subtitle cues are split and merged into sentences (see Splitting). Identical sentences are stored once and keep every place they occur.
2. **"Identical" means the same words.** The dedupe key is the Turkish-lowercased text with punctuation removed and spaces collapsed, so `Evet.` and `Evet!` are one sentence. The card shows the most common written form.
3. **Sentence IDs are stable integers** derived from the dedupe key: the first 13 hex digits of its SHA-256. Review progress survives re-imports. Never change the key normalization without a migration.
4. **Each sentence gets four LLM fields:** `level` (CEFR A1 to C2), `type` (statement, question, imperative, exclamation, interjection, fragment), `literal` (English following the Turkish word order, suffix meanings joined with hyphens, such as `where-to going-you?`), and `colloquial` (natural English). The level is the lowest CEFR level at which a learner understands the whole sentence, counting both vocabulary and grammar.
5. **The LLM is GPT-6.1 Sol at medium thinking in fast mode, on Hanif's ChatGPT plan through Pi on the Pro** (`pi -p --model openai/gpt-6.1-sol --thinking medium -e pipeline/fast-tier.ts`). Hanif chose it on 2026-11-13 after blind judging (Fable 5.2 and GPT-6 Astra) rated Sol better than Opus, Sonnet, and Haiku, with low, medium, high, and xhigh equal. Fast mode is OpenAI's priority service tier, which `pipeline/fast-tier.ts` adds to every request; it is about 30% faster per batch and costs about twice the plan usage. Batches are about 120 sentences from one episode in subtitle order, with the overlapping English subtitle cues as context. There is no LLM key in the Worker. Sol batches run at most 6 at a time (`claude-code/*` models at most 3). The run refuses to start unless Pi reports provider `openai` (an `openai/...` id without the ChatGPT login falls through to paid OpenRouter), and it reads the ChatGPT weekly meter (`chatgpt.com/backend-api/wham/usage`, `primary_window.used_percent`) before starting and after every batch only to log it. It never stops on that meter: Hanif allowed the run the whole weekly quota and the account's extra credits, which were free bonus credits from OpenAI (2026-11-13). It does stop on a hard provider refusal (rate limit, usage limit, out of credits, HTTP 402 or 429), and the 6-hourly `run.sh` restarts it. `claude-code/*` models still stop at 70% of the Claude weekly meter. Never-translated sentences go first in episode order, then rows made by earlier models (Haiku and Sonnet) are redone with `--keep-models`. Rows from `openai/gpt-6.1-sol` and `openai-codex/gpt-6.1-sol` (medium and xhigh) are kept.
6. **The corpus never enters git.** The subtitles are copyrighted, so the extracted sentences, translations, and generated SQL live in the ignored `data/` folder on the Pro. Tests use synthetic subtitles only. The Pro's `data/` is the only copy outside D1.
7. **Sentences reach D1 only once translated,** because a sentence without a level can't be filtered. The importer uploads only rows whose content changed since the last upload and caps itself at 40,000 rows a day. The account is on Workers Paid (since 2026-10-26), so D1 has no daily row limits (25 billion rows read and 50 million written a month are included); the cap only keeps one upload small. The importer rewrites `meta` on every upload, counting only rows that are in D1 after that upload, so the episode list never offers an episode whose rows are still queued.
8. **Card filters read lookup tables, never a scan of `sentences`** (2026-11-17). `card_index` holds every sentence that has no review yet, once under episode 0 ("all episodes") and once per episode it occurs in, with its level, type, and length bucket. `card_counts` holds the number of sentences in each (episode, level, type, length) cell. Triggers on `sentences` and `reviews` keep both in step, so the importer and the review write need no extra statements. A new-card query first reads the cell counts for its episode (about 100 rows), then either walks that episode in ID order (a stable shuffle, since IDs are hashes) and stops at the limit, or, when the filter is rare (C2, one type in one episode), seeks the matching cells through `card_index_cell`. It picks whichever reads fewer rows, so every filter costs a few hundred rows instead of up to 700,000. Due cards come from the `reviews_due` index, oldest first. The tables cost about 2.2 extra rows written per imported sentence and 3 per first review. The importer must upsert (`INSERT ... ON CONFLICT(id) DO UPDATE`), never `INSERT OR REPLACE`, which skips the delete trigger and wipes `breakdown`.
9. **Spaced repetition is deliberately simple.** "Again" makes the card due in 1 minute and resets its interval. "Know it" sets the interval to 1 day the first time, then multiplies it by 2.5. The due cards that match the filters come first, then new cards. An answer carries `seen`, the review's `last` value the card was shown with (0 for a new card), and applies only if the review is still in that state, so the client can send an answer again after a lost response without multiplying the interval twice.
10. **Default filters:** levels A1 and A2, all episodes, all lengths, every type except fragment.
11. **No agent hostname.** The pipeline imports with `bunx wrangler d1 execute --remote --file` from the Pro, so the Worker needs no bearer-token API.

12. **Every sentence gets a word breakdown** (Hanif, 2026-11-17): D1 `sentences.breakdown` is a JSON array with one `{w, base, meaning, parts}` per spoken word of `tr`, in order. A spoken word is a whitespace-separated piece of `tr` with its surrounding punctuation stripped; punctuation-only pieces (`...`, `-`) are not words. `pipeline/breakdown.ts` generates it with GPT-6.2 Sol (it won a blind test against 6.1 Sol, 2026-11-17) at medium thinking on the normal service tier, 6 batches at a time, each at most 500 words and 120 sentences, A1 sentences first, then A2 to C2, each level in episode and subtitle order. It stores results in the `breakdowns` table of `data/llm.sqlite` and logs each batch in `breakdown_runs`. A sentence is stored only when its `w` values, Turkish-lowercased and with apostrophes ignored, match its words exactly (`w` is stored as written in `tr`) and every entry has a `base` and a `meaning`; failed sentences are retried on the next run, and a batch is rejected when more than 10% fail. No field has a length cap. Output that can't be decoded at all charges no sentence: the batch is retried in halves down to 15 sentences and then one sentence at a time, so only a sentence that still can't be decoded on its own is charged. A sentence that fails validation 3 times is skipped (table `breakdown_attempts`) until a run with `--retry-exhausted`, and each run's last log line lists the skipped IDs. Only one generator runs per data folder (`breakdown.lock`). Like translation, it runs on the ChatGPT account's credits and logs the weekly meter. Overloaded, 5xx, timeout, and network errors retry the batch 3 times (30, 60, and 120 s apart) and then move on. A provider refusal (rate limit, usage limit, quota, credits, 402 or 429) stops the run with exit code 75, which the next run resumes. Only Pi's last assistant message counts, because Pi retries internally. A failed probe call, a wrong provider (checked first), Pi exiting with no reply and no recognizable transient or refusal message, or any other error exits 1, and `run.sh` uploads what was checkpointed and then exits with that status. `pipeline/export-breakdown.ts --apply` uploads changed breakdowns (hashes in `uploaded_breakdown`), at most 50,000 rows a run, and does nothing until remote D1 has the column. `export.ts` upserts only the columns it owns, so a translation re-upload keeps the breakdown. The account is on Workers Paid, so the 40,000-row cap in Decision 7 only keeps upload files small.

The redesign of 2026-11-17 (Hanif asked for a better look, live filters, more speed, and the Neden way of explaining a sentence) added these:

13. **The card explains a sentence the way Neden does, in three steps.** The front is the Turkish sentence alone. The first reveal puts each word's meaning under it and shows the literal line; the second shows the natural English and the answer buttons. Tapping a word at any step opens its meaning card: the word, its dictionary form, its meaning in this sentence, and what its endings add. A tap on the card outside a word reveals the next step.
14. **Word meanings come with the card, never from a new request.** `sentences.breakdown` is a JSON array with one `{"w", "base", "meaning", "parts"}` object per word, or NULL until it is generated (a separate pipeline). A word is a whitespace-separated piece of `tr` with the punctuation around it removed; pieces with no letter or digit are not words (`src/words.ts`, the same rule as `written()` in `pipeline/words.ts`, Decision 12; `tests/words.test.ts` checks that the two agree), and entry *i* belongs to word *i*. A sentence without a breakdown (or whose breakdown has a different number of entries than the sentence has words) falls back to the chunks of the literal gloss when their count equals the word count; otherwise its words can't be tapped.
15. **Filters apply as they change.** There is no Apply button. The first change loads at once and further changes within 150 ms are sent as one request; every change at once aborts the request in flight, drops the queued cards, and dims the card on screen so it can't be answered; only the replacement request is debounced, so a response for filters that are no longer set can never show a card. The panel shows how many sentences match (reviewed or not). Filters live in `localStorage`; unchecking the last level or type is ignored instead of meaning "all". The filter counts come from `/api/meta`, cached in `localStorage` and refreshed in the background.
16. **Answers are optimistic and never lost.** Again and Know it show the next card at once. Each answer is stored as its own `localStorage` entry (`cumle.answer.<id>.<seen>`, `src/outbox.ts`) and sent in the background, in order, retrying with backoff (1 s doubling to 30 s) until the server has it; the header says when answers are waiting. A tab removes only the entry the server acknowledged, so two tabs never erase each other's answers, and a new tab sends what a closed tab left behind (`seen` makes a double send harmless). If an answer can't be stored, the card stays, marked "Saving your answer…", until the server has it. Only a 400 or 404 drops an answer, and the header says so. Changing filters replaces the queue but not the stored answers. The client fetches the next 20 cards when 6 are left, using the highest new-card ID it has seen as `after`, and drops any fetched card it has already answered unless the card's review is at least as new as that answer. A page that held only such cards is not the end of the deck: the client fetches the next page, or waits for the answers to save and asks again, before it says every card is answered.
17. **Layout.** On a phone the card fills the screen and the filters are a bottom sheet. From 1000 px the filters are a rail beside a card of fixed reading width, centered, so nothing stretches on a wide window. System fonts only (a serif stack for Turkish), dark theme. Keyboard: Space or Enter reveals, 1 is Again, 2 is Know it, the arrow keys step through the words, Escape closes the word card or the filter sheet.
18. **The script and stylesheet have content-hashed names** (`scripts/build.ts`) and are served `immutable` for a year; the HTML is revalidated on every load. Every asset still passes Access verification in the Worker.

## Layout

- `pipeline/`: Bun scripts that run on the Pro. `srt.ts` parses and splits subtitles, `extract.ts` builds `data/sentences.jsonl`, `translate.ts` runs the LLM batches into `data/llm.sqlite`, and `export.ts` writes upload SQL and applies it.
- `src/`: the Worker (Hono): `index.ts` (host check, Access, headers, assets), `auth.ts`, `api.ts`. `public/` and `src/client.ts`: the study UI, bundled by `scripts/build.ts` into `dist/` with hashed names. `src/words.ts`: the UI's word splitter, which must agree with `pipeline/words.ts`.
- `scripts/measure.ts`: prints D1 rows read and written per API request against the local D1. `scripts/browser-checks.mjs`: headless-browser checks of the study UI, copied to and run from a folder outside the repo (its header says how).
- `src/outbox.ts`: the per-answer storage for unsent answers.
- `pipeline/` run order: `extract.ts`, then `translate.ts` (resumable), then `export.ts --apply`. `pipeline/run.sh` does the last two and runs every 6 hours from the Pro LaunchAgent `com.hanif.cumle-sync` (log `data/sync.log`) until every sentence is translated and uploaded.
- `pipeline/run.sh` then runs `breakdown.ts` (resumable, most of a day per run) in the foreground and `export-breakdown.ts --apply`.
- `migrations/`: D1 schema: `0001_initial.sql`, `0002_breakdown.sql` (the `breakdown` column), `0003_card_index.sql` (lookup tables, triggers, and their backfill: about 700,000 rows written once). `tests/`: splitter, word, build, and Worker tests (Bun test, Miniflare D1 with every migration applied).

## Splitting

Input: every `NNN - … .tr.srt` under `~/Documents/Video/Leyla ile Mecnun/Season */` (Seasons 1 to 3, episodes 1 to 104). Episode number is the first three digits of the file name.

1. Drop `<i>`-style tags and `{…}` styling. A line that is only `[…]` (music, laughter, a speaker name) is dropped; if text follows it in the same cue, that text starts a new speaker turn. A `[Name]` before text on a line is removed and marks a speaker turn.
2. A leading `-` marks a speaker turn. A turn ends the open sentence, except that the first dashed line of a cue continues an unfinished sentence from the previous cue (`…algılamamak` / `-gerekiyor.`).
3. A sentence ends at `.`, `!`, or `?` when the next text starts with an uppercase letter, digit, quote, or dash, or when the text ends. `...`, `…`, and a trailing `--` (interruption) end a sentence only when the next text starts with an uppercase letter; otherwise they are a hesitation (`Sekiz... sekize`).
4. A gap of more than 2 seconds between cues ends the open sentence.
5. A sentence keeps the start time of its first cue and the end time of its last cue.
6. Sentences with no letters are dropped.

## Data model (D1)

```sql
sentences(id INTEGER PRIMARY KEY, tr TEXT, literal TEXT, colloquial TEXT, level TEXT, type TEXT,
  words INTEGER, n_occ INTEGER, eps TEXT /* JSON [episode,...] */, occ TEXT /* JSON [[episode,startMs,endMs],...] first 20 */,
  breakdown TEXT /* JSON [{w,base,meaning,parts},...] one per word, or NULL */)
reviews(id INTEGER PRIMARY KEY /* sentence id */, due INTEGER /* ms */, interval REAL /* days */, reps INTEGER, lapses INTEGER,
  last INTEGER /* ms of the last answer; also the review's version, so it always increases */)  -- index reviews_due(due)
meta(key TEXT PRIMARY KEY, value TEXT)  -- 'episodes' JSON [[ep, sentences]], 'levels' JSON {A1: n, ...}, 'updated'
-- Kept by triggers (Decision 8). ep 0 is "all episodes"; len is 0 short, 1 medium, 2 long.
card_index(ep, id, level, type, len, PRIMARY KEY (ep, id)) WITHOUT ROWID  -- sentences with no review; index card_index_cell(ep, level, type, len, id)
card_counts(ep, level, type, len, n, PRIMARY KEY (ep, level, type, len)) WITHOUT ROWID  -- all sentences per cell
```

## API (UI hostname, Access JWT required)

- `GET /api/meta` → `{episodes:[[ep,count]], levels:{A1:n,...}, types:{...}, total, reviewed, due}`.
- `GET /api/cards?levels=A1,A2&types=statement,question&ep=70&len=short|medium|long&limit=20&after=<id>` → `{cards:[Card], due:n, total:n}`. Due cards first (oldest due), then new cards in ID order. `after` returns only new cards with a larger ID (the next page). `due` is the number of due cards that match; `total` is the number of sentences that match, reviewed or not. `len`: short is 1 to 4 words, medium 5 to 9, long 10 or more.
- `POST /api/review` `{id, result:"again"|"known", seen?:n}` → `{id, due, interval, last, applied}`. With `seen`, the answer applies only if the review's `last` equals it (0 means no review yet); otherwise nothing is written, `applied` is false, and the current state is returned. Without `seen` it always applies. Unknown ID → 404.
- Card: `{id, tr, literal, colloquial, level, type, words, eps:[...], occ:[[ep,startMs,endMs]], n_occ, breakdown:null|[{w,base,meaning,parts}], review:null|{due,interval,reps,last}}`. A stored breakdown that isn't a JSON array of word entries comes back as `null`.

All other paths serve the static app through the Worker. Errors are JSON `{error}`.

## Auth

`cumle.hanifcarroll.com` is a custom domain, `workers_dev` and preview URLs are off, and assets run through the Worker. The Worker verifies `Cf-Access-Jwt-Assertion` (or the `CF_Authorization` cookie) as RS256 against the team certs and the app's `aud`, and returns 403 when `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is missing. `DEV_ALLOW_INSECURE=true` works only on localhost.

## Deploys

GitHub Actions (`.github/workflows/ci-deploy.yml`, "Gate and deploy") runs typecheck, tests, and build (`bun run check`) on every push, and on `main` applies D1 migrations and then deploys. It uses the user token `Cümle GitHub Actions deploy` (Workers template, D1 Edit, Workers Routes on hanifcarroll.com, no expiry) from the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repo secrets; a copy lives on the VPS at `~/.config/cumle/cloudflare-deploy-token` (600). Workers Builds is not connected, so production changes only through Actions after the gate passes.

Data imports are separate and manual from the Pro (`bun pipeline/export.ts --apply`).

## Cost limits

The account is on Workers Paid, so D1 has no daily caps; rows read still matter because they are time.

- `/api/cards` reads 100 to 250 rows for any filter (`bun scripts/measure.ts` prints the numbers): the cell counts for one episode, the due reviews, and the cards it returns.
- `/api/review` is one D1 round trip: about 16 rows read and 4 written for a first answer (the review plus the sentence's `card_index` rows), 1 written after that.
- Per-level counts live in `meta`, and per-filter counts in `card_counts`, never in `COUNT(*)` over `sentences`.
