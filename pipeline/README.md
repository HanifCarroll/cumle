# Corpus Pipeline

Offline scripts that turn local Turkish `.tr.srt` (and optional `.en.srt`) subtitle files and episode videos into a deduplicated, breakdown-annotated, forced-aligned D1 and R2 dataset.

All generated intermediate files live under an ignored local `data/` directory and never enter Git.

## Prerequisites

- [Bun](https://bun.sh/) `1.3.14+`
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) authenticated to your Cloudflare account for `--apply` D1/R2 exports
- Optional for media encoding (`export-media.ts`): `ffmpeg` and `cwebp`
- Optional for forced audio alignment (`align-audio.ts`): `uv` (runs Python 3.12 with `torch==2.8.0` and `torchaudio==2.8.0` `MMS_FA`)
- Optional for LLM translation and breakdown generation (`translate.ts`, `breakdown.ts`): `pi` CLI configured with a model provider

## Typical pipeline order

1. **Extract and clean sentences from subtitles:**
   ```sh
   bun pipeline/extract.ts /path/to/subtitles --out data --allow-missing-fixes
   ```
   Produces `data/sentences.jsonl` and `data/en-cues.json`. Pass `--data <dir>` without `--allow-missing-fixes` when maintaining an existing `data/tr-fixes.json` override file.

2. **Translate and assign CEFR levels (resumable):**
   ```sh
   bun pipeline/translate.ts --model openai/gpt-6.1-sol --thinking medium
   ```
   Checkpoints translations, literal glosses, CEFR levels, and sentence types into `data/llm.sqlite`.

3. **Generate word-by-word breakdowns (resumable):**
   ```sh
   bun pipeline/breakdown.ts --model openai/gpt-6.2-sol --thinking medium
   ```
   Populates `breakdowns` in `data/llm.sqlite` and validates word alignment against `src/shared/words.ts`.

4. **Upload sentences and breakdowns to D1:**
   Dry-run by default; pass `--apply` to execute against remote D1:
   ```sh
   bun pipeline/export.ts --apply
   bun pipeline/export-breakdown.ts --apply
   ```

5. **Populate grammar tags, `i+1` lemma frequencies, and episode lines:**
   ```sh
   bun pipeline/export-tags.ts --apply
   bun pipeline/export-index.ts --apply
   ```

6. **Encode and upload episode audio and sprite sheets to R2:**
   ```sh
   bun pipeline/export-media.ts --episodes 1-10 --videos /path/to/videos
   ```
   Encodes 36 kbps mono `.m4a` audio and `10×10` `320×180` WebP sprite sheets, uploads them to R2, and updates `meta.media`.

7. **Run forced audio alignment (`MMS_FA`) and update D1 timestamps:**
   ```sh
   bun pipeline/align-audio.ts --episodes 1-10 --videos /path/to/subtitles --data data
   bun pipeline/export-aligned.ts --episodes 1-10 --apply
   ```

8. **Prune low-quality fragments and deduplicate variants:**
   ```sh
   bun pipeline/prune-low-quality.ts --apply
   ```
   Migrates existing reviews to the canonical survivor before removing duplicate or fragment cards.
