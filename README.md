# Cümle

Turkish sentence flashcards, word-by-word morphology breakdowns, reading-only grammar lessons, and forced-aligned audio clips built on Cloudflare Workers, D1, and R2.

Cümle turns dialogue from Turkish subtitle tracks into spaced-repetition flashcards. A card shows a Turkish sentence first. One reveal shows each word's meaning in context, tappable grammar chips, and natural English together, and tapping any word opens a root-and-endings breakdown card.

> **Note on media and subtitles:** No copyrighted video, audio, or subtitle corpus is included in this repository. A synthetic 18-card demo dataset (`scripts/seed-demo.ts`) lets you run the full app locally right away, and the offline pipeline in [`pipeline/`](pipeline/README.md) works on your own `.srt` subtitles and video files.

## What it does

- **One-step sentence flashcards:** Reveal per-word contextual meanings, grammar tags, and natural English at once, then mark **Again** or **Know it** with optimistic background sync and simple spaced repetition.
- **Word cards and Ending X-Ray:** Tap any word to see its dictionary form, contextual meaning, and root cut from its suffixes. Toggle **X-Ray** (`X`) to highlight stems and endings across the whole sentence.
- **21 reading-only grammar lessons:** Open short, plain-English lessons from any grammar chip on a card or from the **Lessons** tab, then jump straight into matching flashcards.
- **Automatic `i+1` ordering:** Ranks unreviewed sentences by unknown lemmas (`sentence_vocab` and `lemma_freq`) so sentences with one new high-frequency word surface first.
- **Episode Reader and Pre-Watch Prep:** Read an episode's lines in chronological order with inline glosses and audio, or drill a 20-card vocabulary prep deck before watching.
- **60-second contrast sprints:** Practice high-confusion Turkish patterns such as `-eme` (can't) versus `-me` (not) and noun cases under a 60-second timer.
- **Forced-aligned standalone audio clips:** Streams exact sentence-level `.m4a` clips sliced on the fly from per-episode audio in R2, plus `10×10` WebP scene sprite previews.
- **Screen-context Ask AI drawer:** Optional DeepSeek sidebar (`C`) that receives structured context from whichever view or card is on screen.

## Quick start (local demo)

Requires [Bun](https://bun.sh/) `1.3.14+`.

```sh
bun install --frozen-lockfile
cp .dev.vars.example .dev.vars
bun run seed:demo && bun run dev
```

Open `http://localhost:8787` to explore the app with 18 synthetic Turkish sentences across CEFR A1–B2, complete with word breakdowns, grammar tags, Episode Reader, Pre-Watch Prep, and Sprints.

## Architecture and technical highlights

- **Runtime stack:** Cloudflare Workers ([Hono](https://hono.dev/)), Cloudflare D1 (SQLite), Cloudflare R2, and a zero-framework TypeScript browser SPA bundled with `Bun.build` using content-hashed immutable assets.
- **Fast D1 filtering (`migrations/0003_card_index.sql`):** Instead of scanning the full `sentences` table on every filter change, D1 triggers maintain `card_index` (unreviewed sentences per episode and global episode `0`) and `card_counts` (per-cell counts). Queries read cell counts first, then pick either an ID-ordered walk or an indexed rare-cell seek.
- **Zero-FFmpeg runtime clip slicing (`src/worker/mp4-clip.ts`):** Parses ISO BMFF (`moov`/`trak`/`stbl`) sample tables from episode `.m4a` files in R2 and returns standalone faststart `.m4a` clips so Safari, Chrome, and iOS WebKit play exact timestamps from frame `0`.
- **Fail-closed authentication (`src/worker/auth.ts`):** Verifies Cloudflare Access RS256 JWTs against team JWKS certificates and returns `403` whenever `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is missing (unless `DEV_ALLOW_INSECURE=true` on `localhost`).

## Where to start reading

- **Worker entry point:** [`src/index.ts`](src/index.ts) — host enforcement, Cloudflare Access auth, CSP headers, and route wiring.
- **API and D1 queries (`src/worker/`):**
  - [`src/worker/api.ts`](src/worker/api.ts) — `/api/meta`, `/api/cards`, `/api/review`, `/api/episode/:ep`, `/api/episode/:ep/prep`, `/api/sprint`, and inline card `PATCH`/`DELETE`.
  - [`src/worker/media.ts`](src/worker/media.ts) and [`src/worker/mp4-clip.ts`](src/worker/mp4-clip.ts) — R2 HTTP `Range` streaming and `.m4a` sample-table slicing.
  - [`src/worker/chat.ts`](src/worker/chat.ts) — DeepSeek SSE tutor with invisible screen-context prompts.
- **Browser app (`src/client/`):**
  - [`src/client/app.ts`](src/client/app.ts) — main study UI, card rendering, word cards, filter drawer, and view orchestration.
  - [`src/client/outbox.ts`](src/client/outbox.ts) — optimistic `localStorage` review sync queue.
  - [`src/client/media-player.ts`](src/client/media-player.ts) — clip playback and iOS WebKit gesture unlock handling.
- **Shared Turkish language logic (`src/shared/`):**
  - [`src/shared/parts.ts`](src/shared/parts.ts) — parses free-text morphology notes into validated root-and-ending splits.
  - [`src/shared/grammar.ts`](src/shared/grammar.ts) and [`src/shared/lessons.ts`](src/shared/lessons.ts) — 21 grammar tag detectors and reading lessons.
  - [`src/shared/vocab.ts`](src/shared/vocab.ts) — lemma normalization, `i+1` scoring, and diversity round-robin ranking.
  - [`src/shared/dedupe.ts`](src/shared/dedupe.ts) and [`src/shared/card-quality.ts`](src/shared/card-quality.ts) — Turkish canonical deduplication and fragment pruning.
- **Database schema:** [`migrations/`](migrations/0001_initial.sql)
- **Offline corpus pipeline:** [`pipeline/README.md`](pipeline/README.md)

## Repository map

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Cloudflare Worker entry point |
| `src/worker/` | API routes, Access JWT verification, R2 media streaming, MP4 clip slicer, and DeepSeek chat |
| `src/client/` | Browser SPA controllers, optimistic review outbox, audio player, and URL state sync |
| `src/shared/` | Pure Turkish morphology, grammar tagging, `i+1` scoring, deduplication, and sprint logic |
| `public/` | Static HTML shell, CSS, icons, and web manifest |
| `migrations/` | D1 SQL migrations (`0001` through `0005`) |
| `pipeline/` | Offline SRT extraction, LLM translation/breakdown generation, forced alignment, and D1/R2 export |
| `scripts/` | Asset bundler, synthetic demo seeder, D1 row-read profiler, and Playwright check script |
| `tests/` | Unit and Miniflare integration tests |

## Self-hosting on Cloudflare

1. Copy [`wrangler.example.jsonc`](wrangler.example.jsonc) to `wrangler.jsonc` and fill in your D1 `database_id`, `APP_HOST`, `routes`, `ACCESS_TEAM_DOMAIN`, and `ACCESS_AUD`.
2. Create the D1 database and R2 bucket, then apply migrations:
   ```sh
   bunx wrangler d1 create cumle
   bunx wrangler r2 bucket create cumle-media
   bun run migrate:production
   ```
3. Optional: set `DEEPSEEK_API_KEY` as a Worker secret (`bunx wrangler secret put DEEPSEEK_API_KEY`) to enable the Ask AI drawer.
4. Build and deploy:
   ```sh
   bun run deploy
   ```
5. Put a Cloudflare Access application in front of your custom domain so the browser sends `Cf-Access-Jwt-Assertion` / `CF_Authorization` cookies to the Worker.

## Tests and checks

```sh
bun run check   # TypeScript checks (worker + client), full test suite, and dist/ bundle
```

More technical design notes live in [`SPEC.md`](SPEC.md). Contributions are welcome; see [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`SECURITY.md`](SECURITY.md).

## License

Cümle's source is [MIT licensed](LICENSE).
