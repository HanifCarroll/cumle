#!/usr/bin/env python3
"""Forced audio alignment for Cumle Turkish episodes using Meta MMS_FA (torchaudio 2.8).

Uses batched 30s FP16 spans on Apple Silicon MPS for acoustic emissions, then aligns each
subtitle cue independently on CPU so noisy/singing neighbors never derail adjacent lines.

Usage:
  uv run --python 3.12 --with torch==2.8.0 --with torchaudio==2.8.0 pipeline/align-audio.py --manifest <manifest.json>
  python3 pipeline/align-audio.py --self-test
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import time
from typing import Any

SAMPLE_RATE = 16_000
WINDOW_PAD_MS = 1_500
SPAN_MAX_MS = 30_000
SPAN_MAX_GAP_MS = 4_000
SPAN_SAMPLES = (SPAN_MAX_MS * SAMPLE_RATE) // 1000
BATCH_SIZE = 4
MIN_ALIGNED_SCORE = 0.15
SOLO_RECOVERY_MIN_SCORE = 0.25
CUE_TOLERANCE_MS = 2_500
MAX_ALIGNED_DUR_MS = 25_000
MIN_CLIP_MS = 250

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
    # Apply Turkish I/İ lowercasing before .lower() so dotless ı and dotted i stay accurate.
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


def build_spans(cues: list[dict[str, Any]], audio_ms: int) -> list[dict[str, Any]]:
    """Pack nearby padded cues into <=30s audio spans for batched GPU inference."""
    if not cues or audio_ms <= 0:
        return []
    spans: list[dict[str, Any]] = []
    for cue in cues:
        pad_start = max(0, int(cue["startMs"]) - WINDOW_PAD_MS)
        pad_end = min(audio_ms, int(cue["endMs"]) + WINDOW_PAD_MS)
        if spans:
            cur = spans[-1]
            cand_start = min(cur["startMs"], pad_start)
            cand_end = max(cur["endMs"], pad_end)
            if (cand_end - cand_start <= SPAN_MAX_MS) and (pad_start - cur["endMs"] <= SPAN_MAX_GAP_MS):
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
) -> list[dict[str, Any]]:
    """Apply quality bounds & within-cue monotonicity, falling back to proportional/SRT cleanly."""
    cue_start = int(cue_items[0]["cueStartMs"])
    cue_end = int(cue_items[0]["cueEndMs"])
    cue_dur = cue_end - cue_start
    n = len(cue_items)
    prop = proportional_slices(cue_items, cue_start, cue_end) if n > 1 else [(cue_start, cue_end)]

    valid: list[dict[str, Any] | None] = []
    for item in cue_items:
        raw = raw_by_idx.get(int(item["idx"]))
        if (
            raw is not None
            and raw["endMs"] > raw["startMs"]
            and raw["score"] >= MIN_ALIGNED_SCORE
            and raw["startMs"] >= cue_start - CUE_TOLERANCE_MS
            and raw["endMs"] <= cue_end + CUE_TOLERANCE_MS
            and (raw["endMs"] - raw["startMs"]) <= cue_dur + CUE_TOLERANCE_MS
            and (raw["endMs"] - raw["startMs"]) <= MAX_ALIGNED_DUR_MS
        ):
            valid.append(raw)
        else:
            valid.append(None)

    # Enforce monotonic startMs across aligned sentences within the same cue.
    prev_start = -1
    for i, v in enumerate(valid):
        if v is None:
            continue
        if v["startMs"] < prev_start:
            valid[i] = None
        else:
            prev_start = v["startMs"]

    fallback_source = "proportional" if n > 1 else "srt"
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
            if finalized and p_start < finalized[-1]["startMs"]:
                p_start = min(finalized[-1]["startMs"], cue_end - 1)
                p_end = max(p_start + 1, p_end)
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

    use_lengths = True
    for b0 in range(0, len(standard_indices), BATCH_SIZE):
        batch_meta = standard_indices[b0 : b0 + BATCH_SIZE]
        bs = len(batch_meta)
        batch_buf = torch_mod.zeros((bs, SPAN_SAMPLES), dtype=torch_mod.float32)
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
                else max(1, round(total_frames * (raw_lens[k] / float(SPAN_SAMPLES))))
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
            raw_start = max(0, mid - MIN_CLIP_MS // 2)
            raw_end = raw_start + MIN_CLIP_MS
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
) -> dict[int, dict[str, Any]]:
    """Slice a single cue (+-1500ms pad) out of a span emission and align it on CPU."""
    if span_em is None or int(span_em.shape[0]) == 0 or span_end_ms <= span_start_ms:
        return {}
    frame_ms = float(span_end_ms - span_start_ms) / float(span_em.shape[0])
    pad_start = max(span_start_ms, int(cue["startMs"]) - WINDOW_PAD_MS)
    pad_end = min(span_end_ms, int(cue["endMs"]) + WINDOW_PAD_MS)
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

    # Multi-sentence cue recovery: if some lines passed (>=0.15) and another failed (<0.15),
    # retry the failed line solo on em_slice and keep it only if clearly confident (>=0.25).
    if len(cue["items"]) > 1:
        passed_any = any(r["score"] >= MIN_ALIGNED_SCORE for r in raw_out.values())
        failed_idxs = [idx for idx in word_ranges if (idx not in raw_out) or (raw_out[idx]["score"] < MIN_ALIGNED_SCORE)]
        if passed_any and failed_idxs:
            for idx in failed_idxs:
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


def align_episodes(manifest_path: str) -> None:
    """Load MMS_FA once and align every episode listed in the manifest."""
    import torch
    import torchaudio

    manifest = json.loads(open(manifest_path, encoding="utf-8").read())
    episodes: list[dict[str, Any]] = manifest["episodes"]
    if not episodes:
        return

    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    bundle = torchaudio.pipelines.MMS_FA
    wrapper = bundle.get_model(with_star=False)
    wav2vec_model = wrapper.model.to(device).eval()
    if device.type == "mps":
        wav2vec_model = wav2vec_model.half()
    tokenizer = bundle.get_tokenizer()
    aligner = bundle.get_aligner()
    print(f"[align-audio] loaded MMS_FA wav2vec2 ({'fp16' if device.type == 'mps' else 'fp32'}) on {device}; processing {len(episodes)} episode(s)", flush=True)

    for entry in episodes:
        t0 = time.monotonic()
        ep = int(entry["ep"])
        audio_path = str(entry["audioPath"])
        r2_key = str(entry.get("r2Key", f"audio/ep{ep:03d}.m4a"))
        input_path = str(entry["inputPath"])
        output_path = str(entry["outputPath"])
        delete_audio = bool(entry.get("deleteAudioAfter", True))

        ensure_audio_downloaded(audio_path, r2_key)
        pcm = decode_audio_pcm_f32(audio_path)
        waveform = torch.frombuffer(bytearray(pcm), dtype=torch.float32)
        audio_ms = round(float(waveform.shape[0]) / SAMPLE_RATE * 1000.0)

        in_data = json.loads(open(input_path, encoding="utf-8").read())
        items: list[dict[str, Any]] = in_data["items"]
        cues = group_into_cues(items)
        spans = build_spans(cues, audio_ms)
        emissions = compute_span_emissions(spans, waveform, wav2vec_model, device, torch)

        raw_by_idx: dict[int, dict[str, Any]] = {}
        for sp, sp_em in zip(spans, emissions):
            for cue in sp["cues"]:
                raw_by_idx.update(
                    align_cue_from_emission(cue, int(sp["startMs"]), int(sp["endMs"]), sp_em, tokenizer, aligner)
                )

        final_items: list[dict[str, Any]] = []
        for cue in cues:
            final_items.extend(validate_and_finalize_cue(cue["items"], raw_by_idx))
        final_items.sort(key=lambda r: r["idx"])

        aligned_count = sum(1 for r in final_items if r["source"] == "aligned")
        prop_count = sum(1 for r in final_items if r["source"] == "proportional")
        srt_count = sum(1 for r in final_items if r["source"] == "srt")
        scores = [r["score"] for r in final_items if r["source"] == "aligned"]
        avg_score = round(sum(scores) / len(scores), 4) if scores else 0.0
        elapsed = round(time.monotonic() - t0, 2)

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

        if delete_audio and os.path.exists(audio_path):
            os.remove(audio_path)

        pct = (aligned_count / len(final_items) * 100.0) if final_items else 100.0
        print(
            f"ep {ep:03d}: {aligned_count}/{len(final_items)} aligned ({pct:.1f}%), "
            f"prop={prop_count}, srt={srt_count}, avgScore={avg_score:.3f}, {elapsed:.1f}s",
            flush=True,
        )


def run_self_test() -> None:
    """Quick unit tests for Turkish normalization, span packing, and monotonicity fallback."""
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
    assert spans[0]["startMs"] == 0 and spans[0]["endMs"] == 7500 and len(spans[0]["cues"]) == 2
    assert spans[1]["startMs"] == 18500 and spans[1]["endMs"] == 23500 and len(spans[1]["cues"]) == 1

    # Test monotonicity fallback on a multi-sentence cue
    cue_items = [
        {"idx": 0, "id": 10, "tr": "Birinci cümle.", "cueStartMs": 1000, "cueEndMs": 4000},
        {"idx": 1, "id": 11, "tr": "İkinci.", "cueStartMs": 1000, "cueEndMs": 4000},
    ]
    res = validate_and_finalize_cue(
        cue_items,
        {
            0: {"startMs": 2000, "endMs": 3200, "score": 0.7},
            1: {"startMs": 1500, "endMs": 1900, "score": 0.6},  # earlier than idx 0 -> fallback
        },
    )
    assert res[0]["source"] == "aligned"
    assert res[1]["source"] == "proportional"
    assert res[1]["startMs"] >= res[0]["startMs"]
    print("self-test ok")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", help="JSON manifest describing episodes to align")
    parser.add_argument("--self-test", action="store_true", help="Run offline pure-Python tests")
    args = parser.parse_args()
    if args.self_test:
        run_self_test()
    elif args.manifest:
        align_episodes(args.manifest)
    else:
        parser.error("pass --manifest or --self-test")
