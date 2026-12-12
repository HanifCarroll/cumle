#!/usr/bin/env python3
"""Forced audio alignment for Cumle Turkish episodes using Meta MMS_FA (torchaudio 2.8).

Uses batched 15s FP16 spans on Apple Silicon MPS for acoustic emissions, then aligns each
subtitle cue chronologically on CPU inside neighbor-bounded windows so adjacent dialogue
is never stolen.

Usage:
  uv run --python 3.12 --with torch==2.8.0 --with torchaudio==2.8.0 pipeline/align-audio.py --manifest <manifest.json> [--refine-existing]
  python3 pipeline/align-audio.py --self-test
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import time
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any

SAMPLE_RATE = 16_000
MAX_PAD_BEFORE_MS = 500
MAX_PAD_AFTER_MS = 700
NEIGHBOR_LEFT_ALLOW_MS = 120
NEIGHBOR_PREV_ALIGNED_ALLOW_MS = 80
NEIGHBOR_RIGHT_ALLOW_MS = 250
SPAN_MAX_MS = 15_000
SPAN_MAX_GAP_MS = 2_000
SPAN_SAMPLES = (SPAN_MAX_MS * SAMPLE_RATE) // 1000
BATCH_SIZE = 8

MIN_ALIGNED_SCORE = 0.30
SHORT_TEXT_LETTERS = 8
SHORT_MIN_ALIGNED_SCORE = 0.35
SOLO_RECOVERY_MIN_SCORE = 0.35
MAX_LETTERS_PER_SEC = 32.0
MAX_ALIGNED_DUR_MS = 25_000
MIN_CLIP_MS = 250
BOUNDARY_TOLERANCE_MS = 80

_ONES = ("", "bir", "iki", "uc", "dort", "bes", "alti", "yedi", "sekiz", "dokuz")
_TENS = ("", "on", "yirmi", "otuz", "kirk", "elli", "altmis", "yetmis", "seksen", "doksan")

_TR_DIACRITIC_MAP = str.maketrans({
    "ç": "c",
    "ğ": "g",
    "ı": "i",
    "ö": "o",
    "ş": "s",
    "ü": "u",
    "â": "a",
    "î": "i",
    "û": "u",
    "é": "e",
    "è": "e",
    "ê": "e",
    "á": "a",
    "à": "a",
    "ó": "o",
    "ú": "u",
    "’": "'",
    "‘": "'",
    "`": "'",
})


def number_to_turkish_words(n: int) -> str:
    """Convert an integer 0..999999 into spoken ASCII-normalized Turkish words."""
    if n < 0 or n > 999_999:
        return str(n)
    if n == 0:
        return "sifir"
    parts: list[str] = []
    thousands, rem = divmod(n, 1000)
    if thousands == 1:
        parts.append("bin")
    elif thousands > 1:
        parts.append(number_to_turkish_words(thousands))
        parts.append("bin")
    hundreds, rem = divmod(rem, 100)
    if hundreds == 1:
        parts.append("yuz")
    elif hundreds > 1:
        parts.append(_ONES[hundreds])
        parts.append("yuz")
    tens, ones = divmod(rem, 10)
    if tens:
        parts.append(_TENS[tens])
    if ones:
        parts.append(_ONES[ones])
    return " ".join(parts)


def normalize_tr_to_mms_words(text: str) -> list[str]:
    """Normalize Turkish display text to MMS_FA uroman-compatible ASCII tokens."""
    s = text.replace("İ", "i").replace("I", "ı").lower()
    s = re.sub(r"\b\d{1,6}\b", lambda m: f" {number_to_turkish_words(int(m.group(0)))} ", s)
    s = s.translate(_TR_DIACRITIC_MAP)
    s = re.sub(r"[^a-z']+", " ", s)
    words: list[str] = []
    for raw in s.split():
        tok = raw.strip("'")
        if tok:
            words.append(tok)
    return words


def count_letters(text: str) -> int:
    return sum(1 for ch in text if ch.isalpha())


def min_required_score(text: str) -> float:
    return SHORT_MIN_ALIGNED_SCORE if count_letters(text) <= SHORT_TEXT_LETTERS else MIN_ALIGNED_SCORE


def passes_speaking_rate(text: str, dur_ms: int) -> bool:
    n_letters = count_letters(text)
    if n_letters < 5:
        return dur_ms > 0
    min_dur_ms = round(n_letters * 1000.0 / MAX_LETTERS_PER_SEC)
    return dur_ms >= min_dur_ms


def group_into_cues(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Group consecutive chronologically ordered items with the same SRT cue timestamps."""
    cues: list[dict[str, Any]] = []
    for item in items:
        s_ms = int(item["cueStartMs"])
        e_ms = int(item["cueEndMs"])
        if cues and cues[-1]["startMs"] == s_ms and cues[-1]["endMs"] == e_ms:
            cues[-1]["items"].append(item)
        else:
            cues.append({"startMs": s_ms, "endMs": e_ms, "items": [item]})
    return cues


def compute_cue_window(
    cue: dict[str, Any],
    prev_cue: dict[str, Any] | None,
    next_cue: dict[str, Any] | None,
    prev_aligned_end: int | None = None,
    audio_ms: int | None = None,
) -> tuple[int, int]:
    """Compute a neighbor-bounded search window [win_start, win_end] for a subtitle cue."""
    cue_start = int(cue["startMs"])
    cue_end = int(cue["endMs"])
    cue_dur = max(1, cue_end - cue_start)
    core_left = cue_start + min(200, cue_dur // 4)
    core_right = cue_end - min(200, cue_dur // 4)

    left_bound = max(0, cue_start - MAX_PAD_BEFORE_MS)
    if prev_cue is not None:
        left_bound = max(left_bound, int(prev_cue["endMs"]) - NEIGHBOR_LEFT_ALLOW_MS)
    if prev_aligned_end is not None and prev_aligned_end >= 0:
        left_bound = max(left_bound, int(prev_aligned_end) - NEIGHBOR_PREV_ALIGNED_ALLOW_MS)
    win_start = max(0, min(left_bound, core_left))

    right_bound = cue_end + MAX_PAD_AFTER_MS
    if next_cue is not None:
        right_bound = min(right_bound, int(next_cue["startMs"]) + NEIGHBOR_RIGHT_ALLOW_MS)
    win_end = max(right_bound, core_right)
    if audio_ms is not None and audio_ms > 0:
        win_end = min(int(audio_ms), win_end)
    win_end = max(win_start + 1, win_end)
    return win_start, win_end


def build_spans(
    cues: list[dict[str, Any]],
    audio_ms: int,
    max_gap_ms: int = SPAN_MAX_GAP_MS,
    max_span_ms: int = SPAN_MAX_MS,
) -> list[dict[str, Any]]:
    """Pack nearby padded cues into <=max_span_ms audio spans for batched GPU inference."""
    if not cues or audio_ms <= 0:
        return []
    spans: list[dict[str, Any]] = []
    for cue in cues:
        pad_start = max(0, int(cue["startMs"]) - MAX_PAD_BEFORE_MS)
        pad_end = min(audio_ms, int(cue["endMs"]) + MAX_PAD_AFTER_MS)
        if spans:
            cur = spans[-1]
            cand_start = min(cur["startMs"], pad_start)
            cand_end = max(cur["endMs"], pad_end)
            if (cand_end - cand_start <= max_span_ms) and (pad_start - cur["endMs"] <= max_gap_ms):
                cur["startMs"] = cand_start
                cur["endMs"] = cand_end
                cur["cues"].append(cue)
                continue
        spans.append({"startMs": pad_start, "endMs": pad_end, "cues": [cue]})
    return spans


def proportional_slices(items: list[dict[str, Any]], cue_start: int, cue_end: int) -> list[tuple[int, int]]:
    """Split a cue interval proportionally by text length as a fallback for multi-sentence cues."""
    total_dur = max(len(items), cue_end - cue_start)
    weights = [max(1, len(it["tr"].strip())) for it in items]
    total_w = sum(weights)
    out: list[tuple[int, int]] = []
    cursor = cue_start
    for i, w in enumerate(weights):
        if i == len(weights) - 1:
            end = max(cursor + 1, cue_end)
            out.append((cursor, end))
        else:
            remaining_items = len(weights) - 1 - i
            share = max(1, round(total_dur * (w / total_w)))
            end = min(cue_end - remaining_items, cursor + share)
            end = max(cursor + 1, end)
            out.append((cursor, end))
            cursor = end
    return out


def validate_and_finalize_cue(
    cue_items: list[dict[str, Any]],
    raw_by_idx: dict[int, dict[str, Any]],
    win_start_ms: int | None = None,
    win_end_ms: int | None = None,
) -> list[dict[str, Any]]:
    """Apply quality bounds, speaking-rate sanity, and highest-score monotonic DP."""
    cue_start = int(cue_items[0]["cueStartMs"])
    cue_end = int(cue_items[0]["cueEndMs"])
    cue_dur = max(1, cue_end - cue_start)
    n = len(cue_items)
    prop = proportional_slices(cue_items, cue_start, cue_end) if n > 1 else [(cue_start, cue_end)]

    left_limit = (win_start_ms if win_start_ms is not None else max(0, cue_start - MAX_PAD_BEFORE_MS)) - BOUNDARY_TOLERANCE_MS
    right_limit = (win_end_ms if win_end_ms is not None else cue_end + MAX_PAD_AFTER_MS) + BOUNDARY_TOLERANCE_MS

    valid: list[dict[str, Any] | None] = []
    for item in cue_items:
        raw = raw_by_idx.get(int(item["idx"]))
        if raw is None:
            valid.append(None)
            continue
        dur = int(raw["endMs"]) - int(raw["startMs"])
        req_score = min_required_score(item["tr"])
        if (
            dur > 0
            and float(raw["score"]) >= req_score
            and int(raw["startMs"]) >= left_limit
            and int(raw["endMs"]) <= right_limit
            and dur <= cue_dur + 1_200
            and dur <= MAX_ALIGNED_DUR_MS
            and passes_speaking_rate(item["tr"], dur)
        ):
            valid.append(raw)
        else:
            valid.append(None)

    # Keep the highest total-score monotonic subsequence within the cue so one stray low-score
    # item can never discard a clean high-scoring neighbor.
    valid_indices = [i for i, v in enumerate(valid) if v is not None]
    if len(valid_indices) > 1:
        m = len(valid_indices)
        dp = [float(valid[idx]["score"]) for idx in valid_indices]  # type: ignore[index]
        prev_choice = [-1] * m
        for a in range(m):
            ia = valid_indices[a]
            sa = int(valid[ia]["startMs"])  # type: ignore[index]
            for b in range(a):
                ib = valid_indices[b]
                sb = int(valid[ib]["startMs"])  # type: ignore[index]
                if sb <= sa and dp[b] + float(valid[ia]["score"]) > dp[a]:  # type: ignore[index]
                    dp[a] = dp[b] + float(valid[ia]["score"])  # type: ignore[index]
                    prev_choice[a] = b
        best_end = max(range(m), key=lambda k: (dp[k], k))
        keep_pos: set[int] = set()
        cur = best_end
        while cur != -1:
            keep_pos.add(valid_indices[cur])
            cur = prev_choice[cur]
        for idx in valid_indices:
            if idx not in keep_pos:
                valid[idx] = None

    fallback_source = "proportional" if n > 1 else "srt"
    min_fb = min(MIN_CLIP_MS, cue_dur)
    finalized: list[dict[str, Any]] = []
    for i, item in enumerate(cue_items):
        idx = int(item["idx"])
        v = valid[i]
        raw = raw_by_idx.get(idx)
        if v is not None:
            finalized.append({
                "idx": idx,
                "id": int(item["id"]),
                "tr": item["tr"],
                "cueStartMs": cue_start,
                "cueEndMs": cue_end,
                "startMs": int(v["startMs"]),
                "endMs": int(v["endMs"]),
                "score": round(float(v["score"]), 4),
                "source": "aligned",
            })
        else:
            p_start, p_end = prop[i]
            p_start = max(cue_start, min(cue_end - 1, p_start))
            p_end = max(p_start + 1, min(cue_end, p_end))
            if (p_end - p_start) < min_fb:
                p_end = min(cue_end, p_start + min_fb)
                if (p_end - p_start) < min_fb:
                    p_start = max(cue_start, p_end - min_fb)
            finalized.append({
                "idx": idx,
                "id": int(item["id"]),
                "tr": item["tr"],
                "cueStartMs": cue_start,
                "cueEndMs": cue_end,
                "startMs": int(p_start),
                "endMs": int(p_end),
                "score": round(float(raw["score"]), 4) if raw is not None else 0.0,
                "source": fallback_source,
            })
    return finalized


def is_existing_cue_clean(
    cue: dict[str, Any],
    prev_cue: dict[str, Any] | None,
    next_cue: dict[str, Any] | None,
    prev_aligned_end: int | None,
    existing_by_idx: dict[int, dict[str, Any]],
    audio_ms: int | None = None,
) -> bool:
    """Return True if an existing aligned cue already satisfies every quality and boundary rule."""
    win_start, win_end = compute_cue_window(cue, prev_cue, next_cue, prev_aligned_end, audio_ms)
    cue_dur = max(1, int(cue["endMs"]) - int(cue["startMs"]))
    prev_item_start = -1

    for item in cue["items"]:
        idx = int(item["idx"])
        ex = existing_by_idx.get(idx)
        if not ex or int(ex.get("id", -1)) != int(item["id"]):
            return False
        if ex.get("source") != "aligned":
            return False
        s_ms = int(ex["startMs"])
        e_ms = int(ex["endMs"])
        dur = e_ms - s_ms
        score = float(ex.get("score", 0.0))
        if dur < min(MIN_CLIP_MS, cue_dur):
            return False
        if score < min_required_score(item["tr"]):
            return False
        if s_ms < win_start - BOUNDARY_TOLERANCE_MS or e_ms > win_end + BOUNDARY_TOLERANCE_MS:
            return False
        if prev_aligned_end is not None and prev_aligned_end >= 0 and s_ms < int(prev_aligned_end) - NEIGHBOR_PREV_ALIGNED_ALLOW_MS:
            return False
        if dur > cue_dur + 1_200 or dur > MAX_ALIGNED_DUR_MS:
            return False
        if not passes_speaking_rate(item["tr"], dur):
            return False
        if s_ms < prev_item_start:
            return False
        prev_item_start = s_ms
    return True


def decode_audio_pcm_f32(audio_path: str) -> bytes:
    """Decode any audio file via ffmpeg into mono 16 kHz float32 little-endian PCM bytes."""
    proc = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-i",
            audio_path,
            "-f",
            "f32le",
            "-ac",
            "1",
            "-ar",
            str(SAMPLE_RATE),
            "pipe:1",
        ],
        capture_output=True,
        check=True,
    )
    return proc.stdout


def ensure_audio_downloaded(audio_path: str, r2_key: str) -> None:
    """Download an episode's audio from R2 if missing or empty."""
    if os.path.exists(audio_path) and os.path.getsize(audio_path) > 0:
        return
    os.makedirs(os.path.dirname(audio_path), exist_ok=True)
    env = {**os.environ, "CI": "1"}
    subprocess.run(
        [
            "bunx",
            "wrangler",
            "r2",
            "object",
            "get",
            f"cumle-media/{r2_key}",
            "--remote",
            "--file",
            audio_path,
        ],
        env=env,
        check=True,
        stdout=subprocess.DEVNULL,
    )


def _layer_norm_1d(raw: Any, torch_mod: Any) -> Any:
    mean = raw.mean()
    var = raw.var(unbiased=False)
    return (raw - mean) / torch_mod.sqrt(var + 1e-5)


def _finalize_emission(raw_out: Any, torch_mod: Any) -> Any:
    em = torch_mod.nn.functional.log_softmax(raw_out.detach().float().cpu(), dim=-1)
    star = torch_mod.zeros((em.shape[0], 1), dtype=torch_mod.float32)
    return torch_mod.cat((em, star), dim=-1)


def compute_span_emissions(
    spans: list[dict[str, Any]],
    waveform: Any,
    wav2vec_model: Any,
    device: Any,
    torch_mod: Any,
) -> list[Any]:
    """Run batched FP16 wav2vec2 forward passes on spans and return CPU log-softmax + star tensors."""
    infer_dtype = torch_mod.float16 if device.type == "mps" else torch_mod.float32
    emissions: list[Any] = [None] * len(spans)
    standard_indices: list[tuple[int, int, int]] = []
    outlier_indices: list[tuple[int, int, int]] = []

    max_sample = int(waveform.shape[0])
    samples_per_ms = SAMPLE_RATE // 1000
    for idx, sp in enumerate(spans):
        s0 = max(0, int(sp["startMs"]) * samples_per_ms)
        s1 = min(max_sample, int(sp["endMs"]) * samples_per_ms)
        if s1 - s0 < 640:
            continue
        if s1 - s0 <= SPAN_SAMPLES:
            standard_indices.append((idx, s0, s1))
        else:
            outlier_indices.append((idx, s0, s1))

    standard_indices.sort(key=lambda t: t[2] - t[1])
    use_lengths = True
    for b0 in range(0, len(standard_indices), BATCH_SIZE):
        batch_meta = standard_indices[b0 : b0 + BATCH_SIZE]
        bs = len(batch_meta)
        batch_samples = max(s1 - s0 for _, s0, s1 in batch_meta)
        batch_buf = torch_mod.zeros((bs, batch_samples), dtype=torch_mod.float32)
        lengths = torch_mod.zeros((bs,), dtype=torch_mod.int32)
        raw_lens: list[int] = []
        for k, (_, s0, s1) in enumerate(batch_meta):
            raw = waveform[s0:s1]
            n = int(raw.shape[0])
            batch_buf[k, :n] = _layer_norm_1d(raw, torch_mod)
            lengths[k] = n
            raw_lens.append(n)

        with torch_mod.inference_mode():
            if use_lengths:
                try:
                    out, out_lens = wav2vec_model(batch_buf.to(device=device, dtype=infer_dtype), lengths.to(device))
                except RuntimeError:
                    use_lengths = False
                    out, out_lens = wav2vec_model(batch_buf.to(device=device, dtype=infer_dtype), None)
            else:
                out, out_lens = wav2vec_model(batch_buf.to(device=device, dtype=infer_dtype), None)

        total_frames = int(out.shape[1])
        out_lens_list = out_lens.detach().cpu().tolist() if out_lens is not None else None
        for k, (span_idx, _, _) in enumerate(batch_meta):
            valid_frames = (
                int(out_lens_list[k])
                if out_lens_list is not None
                else max(1, round(total_frames * (raw_lens[k] / float(batch_samples))))
            )
            valid_frames = max(1, min(total_frames, valid_frames))
            emissions[span_idx] = _finalize_emission(out[k, :valid_frames], torch_mod)

    for span_idx, s0, s1 in outlier_indices:
        normed = _layer_norm_1d(waveform[s0:s1], torch_mod).unsqueeze(0)
        with torch_mod.inference_mode():
            out, _ = wav2vec_model(normed.to(device=device, dtype=infer_dtype), None)
        emissions[span_idx] = _finalize_emission(out[0], torch_mod)

    return emissions


def _align_tokens_slice(
    em_slice: Any,
    slice_start_ms: float,
    frame_ms: float,
    words: list[str],
    word_ranges: dict[int, tuple[int, int]],
    tokenizer: Any,
    aligner: Any,
) -> dict[int, dict[str, Any]]:
    tokens = tokenizer(words)
    if sum(len(t) for t in tokens) >= int(em_slice.shape[0]):
        return {}
    try:
        word_spans = aligner(em_slice, tokens)
    except RuntimeError:
        return {}

    slice_end_ms = round(slice_start_ms + int(em_slice.shape[0]) * frame_ms)
    out: dict[int, dict[str, Any]] = {}
    for idx, (w0, w1) in word_ranges.items():
        spans = [s for w in word_spans[w0:w1] for s in w]
        if not spans:
            continue
        raw_start = round(slice_start_ms + spans[0].start * frame_ms)
        raw_end = round(slice_start_ms + spans[-1].end * frame_ms)
        total_frames = sum(max(1, s.end - s.start) for s in spans)
        score = sum(s.score * max(1, s.end - s.start) for s in spans) / float(total_frames)
        if raw_end > raw_start and (raw_end - raw_start) < MIN_CLIP_MS:
            mid = (raw_start + raw_end) // 2
            raw_start = max(int(slice_start_ms), mid - MIN_CLIP_MS // 2)
            raw_end = min(slice_end_ms, raw_start + MIN_CLIP_MS)
            raw_start = max(int(slice_start_ms), raw_end - MIN_CLIP_MS)
        out[idx] = {
            "startMs": raw_start,
            "endMs": raw_end,
            "score": score,
        }
    return out


def align_cue_from_emission(
    cue: dict[str, Any],
    span_start_ms: int,
    span_end_ms: int,
    span_em: Any,
    tokenizer: Any,
    aligner: Any,
    win_start_ms: int,
    win_end_ms: int,
) -> dict[int, dict[str, Any]]:
    """Slice a single neighbor-bounded cue window out of a span emission and align it on CPU."""
    if span_em is None or int(span_em.shape[0]) == 0 or span_end_ms <= span_start_ms:
        return {}
    frame_ms = float(span_end_ms - span_start_ms) / float(span_em.shape[0])
    pad_start = max(span_start_ms, win_start_ms)
    pad_end = min(span_end_ms, win_end_ms)
    f0 = max(0, int((pad_start - span_start_ms) / frame_ms))
    f1 = min(int(span_em.shape[0]), int((pad_end - span_start_ms) / frame_ms) + 1)
    if f1 <= f0:
        return {}

    em_slice = span_em[f0:f1]
    slice_start_ms = float(span_start_ms) + f0 * frame_ms

    words: list[str] = ["*"]
    word_ranges: dict[int, tuple[int, int]] = {}
    norm_by_idx: dict[int, list[str]] = {}
    for item in cue["items"]:
        idx = int(item["idx"])
        norm_words = normalize_tr_to_mms_words(item["tr"])
        if not norm_words:
            if words[-1] != "*":
                words.append("*")
            continue
        norm_by_idx[idx] = norm_words
        w0 = len(words)
        words.extend(norm_words)
        word_ranges[idx] = (w0, len(words))
    if words[-1] != "*":
        words.append("*")

    if not word_ranges:
        return {}

    raw_out = _align_tokens_slice(em_slice, slice_start_ms, frame_ms, words, word_ranges, tokenizer, aligner)

    if len(cue["items"]) > 1:
        passed_any = any(
            float(raw_out[idx]["score"]) >= min_required_score(it["tr"])
            for it in cue["items"]
            if (idx := int(it["idx"])) in raw_out
        )
        failed_items = [
            it for it in cue["items"]
            if (idx := int(it["idx"])) in word_ranges
            and ((idx not in raw_out) or (float(raw_out[idx]["score"]) < min_required_score(it["tr"])))
        ]
        if passed_any and failed_items:
            for it in failed_items:
                idx = int(it["idx"])
                solo_words = ["*", *norm_by_idx[idx], "*"]
                solo_res = _align_tokens_slice(
                    em_slice,
                    slice_start_ms,
                    frame_ms,
                    solo_words,
                    {idx: (1, 1 + len(norm_by_idx[idx]))},
                    tokenizer,
                    aligner,
                )
                hit = solo_res.get(idx)
                if hit and hit["score"] >= SOLO_RECOVERY_MIN_SCORE:
                    raw_out[idx] = hit

    return raw_out


def align_episodes(manifest_path: str, refine_existing: bool = False) -> None:
    """Load MMS_FA lazily when needed and align/refine every episode listed in the manifest."""
    manifest = json.loads(open(manifest_path, encoding="utf-8").read())
    episodes: list[dict[str, Any]] = manifest["episodes"]
    if not episodes:
        return

    torch_mod = None
    device = None
    wav2vec_model = None
    tokenizer = None
    aligner = None

    def ensure_model() -> None:
        nonlocal torch_mod, device, wav2vec_model, tokenizer, aligner
        if wav2vec_model is not None:
            return
        import torch
        import torchaudio

        torch_mod = torch
        device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
        bundle = torchaudio.pipelines.MMS_FA
        wrapper = bundle.get_model(with_star=False)
        wav2vec_model = wrapper.model.to(device).eval()
        if device.type == "mps":
            wav2vec_model = wav2vec_model.half()
        tokenizer = bundle.get_tokenizer()
        aligner = bundle.get_aligner()
        print(
            f"[align-audio] loaded MMS_FA wav2vec2 ({'fp16' if device.type == 'mps' else 'fp32'}) on {device}; processing {len(episodes)} episode(s)",
            flush=True,
        )

    def prepare_plan(entry: dict[str, Any]) -> dict[str, Any]:
        ep = int(entry["ep"])
        input_path = str(entry["inputPath"])
        output_path = str(entry["outputPath"])
        in_data = json.loads(open(input_path, encoding="utf-8").read())
        items: list[dict[str, Any]] = in_data["items"]
        cues = group_into_cues(items)

        existing_by_idx: dict[int, dict[str, Any]] = {}
        if refine_existing and os.path.exists(output_path):
            ex_data = json.loads(open(output_path, encoding="utf-8").read())
            existing_by_idx = {int(r["idx"]): r for r in ex_data.get("items", [])}

        clean_flags: list[bool] = [False] * len(cues)
        skip_gpu_srt: list[bool] = [False] * len(cues)
        if refine_existing and existing_by_idx:
            prev_aligned_end: int | None = None
            for i, cue in enumerate(cues):
                prev_cue = cues[i - 1] if i > 0 else None
                next_cue = cues[i + 1] if i + 1 < len(cues) else None
                is_clean = is_existing_cue_clean(cue, prev_cue, next_cue, prev_aligned_end, existing_by_idx)
                clean_flags[i] = is_clean
                if is_clean:
                    last_item = existing_by_idx[int(cue["items"][-1]["idx"])]
                    prev_aligned_end = int(last_item["endMs"])
                else:
                    if len(cue["items"]) == 1:
                        it0 = cue["items"][0]
                        ex0 = existing_by_idx.get(int(it0["idx"]))
                        if (
                            ex0 is not None
                            and int(ex0.get("id", -1)) == int(it0["id"])
                            and (ex0.get("source") != "aligned" or float(ex0.get("score", 0.0)) < min_required_score(it0["tr"]))
                        ):
                            skip_gpu_srt[i] = True
                    prev_aligned_end = int(cue["endMs"])

        need_span_cues: list[tuple[int, dict[str, Any]]] = []
        for i, cue in enumerate(cues):
            if not clean_flags[i] and not skip_gpu_srt[i]:
                need_span_cues.append((i, cue))
            elif (
                clean_flags[i]
                and i > 0
                and not clean_flags[i - 1]
                and not skip_gpu_srt[i - 1]
                and int(cue["startMs"]) - int(cues[i - 1]["endMs"]) <= MAX_PAD_AFTER_MS + 100
            ):
                need_span_cues.append((i, cue))

        return {
            "ep": ep,
            "audio_path": str(entry["audioPath"]),
            "r2_key": str(entry.get("r2Key", f"audio/ep{ep:03d}.m4a")),
            "output_path": output_path,
            "delete_audio": bool(entry.get("deleteAudioAfter", True)),
            "cues": cues,
            "existing_by_idx": existing_by_idx,
            "clean_flags": clean_flags,
            "skip_gpu_srt": skip_gpu_srt,
            "need_span_cues": need_span_cues,
        }

    def fetch_and_decode(audio_path: str, r2_key: str, delete_audio: bool) -> bytes:
        ensure_audio_downloaded(audio_path, r2_key)
        pcm = decode_audio_pcm_f32(audio_path)
        if delete_audio and os.path.exists(audio_path):
            os.remove(audio_path)
        return pcm

    plans = [prepare_plan(entry) for entry in episodes]
    if any(p["need_span_cues"] for p in plans):
        ensure_model()

    with ThreadPoolExecutor(max_workers=1) as io_pool:
        prefetch_future: Future[bytes] | None = None
        if plans and plans[0]["need_span_cues"]:
            p0 = plans[0]
            prefetch_future = io_pool.submit(fetch_and_decode, p0["audio_path"], p0["r2_key"], p0["delete_audio"])

        for idx_p, plan in enumerate(plans):
            t0 = time.monotonic()
            ep = plan["ep"]
            cues = plan["cues"]
            existing_by_idx = plan["existing_by_idx"]
            clean_flags = plan["clean_flags"]
            skip_gpu_srt = plan["skip_gpu_srt"]
            need_span_cues = plan["need_span_cues"]

            cur_future = prefetch_future
            prefetch_future = None
            if idx_p + 1 < len(plans) and plans[idx_p + 1]["need_span_cues"]:
                pn = plans[idx_p + 1]
                prefetch_future = io_pool.submit(fetch_and_decode, pn["audio_path"], pn["r2_key"], pn["delete_audio"])

            cue_span_map: dict[int, tuple[int, int, Any]] = {}
            audio_ms = 0
            if need_span_cues:
                assert cur_future is not None
                pcm = cur_future.result()
                waveform = torch_mod.frombuffer(bytearray(pcm), dtype=torch_mod.float32)
                audio_ms = round(float(waveform.shape[0]) / SAMPLE_RATE * 1000.0)

                span_cues_only = [c for _, c in need_span_cues]
                spans = (
                    build_spans(span_cues_only, audio_ms, max_gap_ms=800, max_span_ms=10_000)
                    if refine_existing
                    else build_spans(span_cues_only, audio_ms)
                )
                emissions = compute_span_emissions(spans, waveform, wav2vec_model, device, torch_mod)
                cue_obj_to_idx = {id(c): i for i, c in need_span_cues}
                for sp, sp_em in zip(spans, emissions):
                    for c in sp["cues"]:
                        cue_span_map[cue_obj_to_idx[id(c)]] = (int(sp["startMs"]), int(sp["endMs"]), sp_em)

            final_items: list[dict[str, Any]] = []
            prev_aligned_end_final: int | None = None
            reused_cues = 0
            skipped_cues = 0

            for i, cue in enumerate(cues):
                prev_cue = cues[i - 1] if i > 0 else None
                next_cue = cues[i + 1] if i + 1 < len(cues) else None
                if clean_flags[i] and is_existing_cue_clean(
                    cue, prev_cue, next_cue, prev_aligned_end_final, existing_by_idx, audio_ms or None
                ):
                    reused_cues += 1
                    reused = [existing_by_idx[int(it["idx"])] for it in cue["items"]]
                    final_items.extend(reused)
                    last_aligned = [r for r in reused if r["source"] == "aligned"]
                    if last_aligned:
                        prev_aligned_end_final = max(int(r["endMs"]) for r in last_aligned)
                    continue

                if skip_gpu_srt[i]:
                    skipped_cues += 1
                    it0 = cue["items"][0]
                    ex0 = existing_by_idx[int(it0["idx"])]
                    final_items.append({
                        "idx": int(it0["idx"]),
                        "id": int(it0["id"]),
                        "tr": it0["tr"],
                        "cueStartMs": int(cue["startMs"]),
                        "cueEndMs": int(cue["endMs"]),
                        "startMs": int(cue["startMs"]),
                        "endMs": int(cue["endMs"]),
                        "score": round(float(ex0.get("score", 0.0)), 4),
                        "source": "srt",
                    })
                    continue

                win_start, win_end = compute_cue_window(cue, prev_cue, next_cue, prev_aligned_end_final, audio_ms or None)
                span_entry = cue_span_map.get(i)
                raw_by_idx: dict[int, dict[str, Any]] = {}
                if span_entry is not None:
                    sp_s, sp_e, sp_em = span_entry
                    raw_by_idx = align_cue_from_emission(
                        cue, sp_s, sp_e, sp_em, tokenizer, aligner, win_start, win_end
                    )
                finalized = validate_and_finalize_cue(cue["items"], raw_by_idx, win_start, win_end)
                final_items.extend(finalized)
                last_aligned = [r for r in finalized if r["source"] == "aligned"]
                if last_aligned:
                    prev_aligned_end_final = max(int(r["endMs"]) for r in last_aligned)

            final_items.sort(key=lambda r: r["idx"])

            aligned_count = sum(1 for r in final_items if r["source"] == "aligned")
            prop_count = sum(1 for r in final_items if r["source"] == "proportional")
            srt_count = sum(1 for r in final_items if r["source"] == "srt")
            scores = [r["score"] for r in final_items if r["source"] == "aligned"]
            avg_score = round(sum(scores) / len(scores), 4) if scores else 0.0
            elapsed = round(time.monotonic() - t0, 2)

            output_path = plan["output_path"]
            os.makedirs(os.path.dirname(output_path), exist_ok=True)
            tmp_out = f"{output_path}.tmp"
            payload = {
                "ep": ep,
                "stats": {
                    "total": len(final_items),
                    "aligned": aligned_count,
                    "proportional": prop_count,
                    "srt": srt_count,
                    "avgScore": avg_score,
                    "elapsedSec": elapsed,
                },
                "items": final_items,
            }
            with open(tmp_out, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False)
            os.replace(tmp_out, output_path)

            pct = (aligned_count / len(final_items) * 100.0) if final_items else 100.0
            extra = f", reused={reused_cues}/{len(cues)}, skipSrt={skipped_cues}" if refine_existing else ""
            print(
                f"ep {ep:03d}: {aligned_count}/{len(final_items)} aligned ({pct:.1f}%), "
                f"prop={prop_count}, srt={srt_count}, avgScore={avg_score:.3f}{extra}, {elapsed:.1f}s",
                flush=True,
            )


def run_self_test() -> None:
    """Unit tests for Turkish normalization, neighbor-bounded windows, rate checks, DP monotonicity, and fallback."""
    assert normalize_tr_to_mms_words("Ben olurum.") == ["ben", "olurum"]
    assert normalize_tr_to_mms_words("İki aya 150 kilo oluruz.") == [
        "iki", "aya", "yuz", "elli", "kilo", "oluruz",
    ]
    assert normalize_tr_to_mms_words("Mecnun’un çay-kahvesi, Iğdır’da!") == [
        "mecnun'un", "cay", "kahvesi", "igdir'da",
    ]
    assert normalize_tr_to_mms_words("... -- '") == []
    assert number_to_turkish_words(1990) == "bin dokuz yuz doksan"
    assert number_to_turkish_words(0) == "sifir"

    # 1. Neighbor-bounded cue window prevents stealing prev cue 80 ms away
    prev_c = {"startMs": 410_035, "endMs": 411_795, "items": []}
    cur_c = {"startMs": 411_875, "endMs": 412_875, "items": []}
    next_c = {"startMs": 412_955, "endMs": 415_395, "items": []}
    w_s, w_e = compute_cue_window(cur_c, prev_c, next_c, prev_aligned_end=411_603, audio_ms=500_000)
    assert w_s == 411_675
    assert w_e == 413_205

    # 2. Short utterances (<= 8 letters) require >= 0.35; longer require >= 0.30
    assert min_required_score("Ben de.") == 0.35
    assert min_required_score("Merhaba dostum.") == 0.30
    short_items = [{"idx": 0, "id": 1, "tr": "Ben de.", "cueStartMs": 10_000, "cueEndMs": 11_500}]
    res_short = validate_and_finalize_cue(short_items, {0: {"startMs": 10_100, "endMs": 10_500, "score": 0.32}}, 9_500, 12_000)
    assert res_short[0]["source"] == "srt"

    # 3. Speaking-rate sanity check rejects 37 letters crammed into 250ms
    assert not passes_speaking_rate("Bu çok uzun bir cümle gerçekten çok uzun.", 250)
    assert passes_speaking_rate("Ben geliyorum.", 500)
    fast_items = [{"idx": 0, "id": 2, "tr": "Bu çok uzun bir cümle gerçekten çok uzun.", "cueStartMs": 10_000, "cueEndMs": 13_000}]
    res_fast = validate_and_finalize_cue(fast_items, {0: {"startMs": 10_100, "endMs": 10_350, "score": 0.85}}, 9_500, 13_500)
    assert res_fast[0]["source"] == "srt"

    # 4. Highest-score monotonic DP keeps strong 2nd item instead of weak 1st item, and fallback avoids 1ms clips
    dp_items = [
        {"idx": 0, "id": 10, "tr": "Tamam.", "cueStartMs": 10_000, "cueEndMs": 13_000},
        {"idx": 1, "id": 11, "tr": "Yarın seninle mutlaka konuşuruz.", "cueStartMs": 10_000, "cueEndMs": 13_000},
    ]
    res_dp = validate_and_finalize_cue(
        dp_items,
        {
            0: {"startMs": 12_100, "endMs": 12_400, "score": 0.40},
            1: {"startMs": 10_200, "endMs": 12_000, "score": 0.91},
        },
        9_500,
        13_500,
    )
    assert res_dp[0]["source"] == "proportional"
    assert res_dp[1]["source"] == "aligned"
    assert (res_dp[0]["endMs"] - res_dp[0]["startMs"]) >= 250

    # 5. Clean existing cue check rejects backward overlap and accepts clean aligned cue
    clean_cue = {
        "startMs": 20_000,
        "endMs": 22_000,
        "items": [{"idx": 5, "id": 50, "tr": "Ben geliyorum."}],
    }
    assert is_existing_cue_clean(
        clean_cue, None, None, 19_000,
        {5: {"idx": 5, "id": 50, "startMs": 20_100, "endMs": 20_700, "score": 0.90, "source": "aligned"}},
    )
    assert not is_existing_cue_clean(
        clean_cue, None, None, 20_500,
        {5: {"idx": 5, "id": 50, "startMs": 20_100, "endMs": 20_700, "score": 0.90, "source": "aligned"}},
    )

    # 6. Span packing
    items = [
        {"idx": 0, "id": 10, "tr": "Birinci.", "cueStartMs": 1000, "cueEndMs": 3000},
        {"idx": 1, "id": 11, "tr": "İkinci.", "cueStartMs": 1000, "cueEndMs": 3000},
        {"idx": 2, "id": 12, "tr": "Üçüncü.", "cueStartMs": 4000, "cueEndMs": 6000},
        {"idx": 3, "id": 13, "tr": "Dördüncü.", "cueStartMs": 20000, "cueEndMs": 22000},
    ]
    cues = group_into_cues(items)
    assert len(cues) == 3 and len(cues[0]["items"]) == 2
    spans = build_spans(cues, audio_ms=60_000)
    assert len(spans) == 2
    assert spans[0]["startMs"] == 500 and spans[0]["endMs"] == 6700 and len(spans[0]["cues"]) == 2
    assert spans[1]["startMs"] == 19500 and spans[1]["endMs"] == 22700 and len(spans[1]["cues"]) == 1
    print("self-test ok")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", help="JSON manifest describing episodes to align")
    parser.add_argument("--refine-existing", action="store_true", help="Reuse clean cues from existing aligned JSON and re-align dirty cues")
    parser.add_argument("--self-test", action="store_true", help="Run offline pure-Python tests")
    args = parser.parse_args()
    if args.self_test:
        run_self_test()
    elif args.manifest:
        align_episodes(args.manifest, refine_existing=args.refine_existing)
    else:
        parser.error("pass --manifest or --self-test")
