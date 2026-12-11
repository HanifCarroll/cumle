#!/usr/bin/env python3
"""Forced audio alignment for Cumle Turkish episodes using Meta MMS_FA (torchaudio 2.8).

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
WINDOW_MAX_GAP_MS = 2_000
WINDOW_MAX_SPAN_MS = 25_000
STAR_CUE_GAP_MS = 400
MIN_ALIGNED_SCORE = 0.15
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


def build_windows(items: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Merge nearby cues into <=25s dialogue windows separated by <=2s silence."""
    cues = group_into_cues(items)
    if not cues:
        return []
    windows: list[list[dict[str, Any]]] = [[cues[0]]]
    for cue in cues[1:]:
        cur = windows[-1]
        prev = cur[-1]
        win_start = cur[0]["startMs"]
        if (cue["startMs"] - prev["endMs"] <= WINDOW_MAX_GAP_MS) and (
            cue["endMs"] - win_start <= WINDOW_MAX_SPAN_MS
        ):
            cur.append(cue)
        else:
            windows.append([cue])
    return windows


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


def align_window(
    window_cues: list[dict[str, Any]],
    waveform: Any,
    audio_ms: int,
    model: Any,
    tokenizer: Any,
    aligner: Any,
    device: Any,
    torch_mod: Any,
) -> dict[int, dict[str, Any]]:
    """Run MMS_FA alignment for one merged window of cues and return raw timing dicts keyed by idx."""
    first_start = int(window_cues[0]["startMs"])
    last_end = int(window_cues[-1]["endMs"])
    win_start_ms = max(0, first_start - WINDOW_PAD_MS)
    win_end_ms = min(audio_ms, last_end + WINDOW_PAD_MS)
    if win_end_ms - win_start_ms < 40:
        return {}

    words: list[str] = ["*"]
    item_word_ranges: dict[int, tuple[int, int]] = {}
    for c_i, cue in enumerate(window_cues):
        if c_i > 0 and (cue["startMs"] - window_cues[c_i - 1]["endMs"] >= STAR_CUE_GAP_MS):
            if words[-1] != "*":
                words.append("*")
        for item in cue["items"]:
            norm_words = normalize_tr_to_mms_words(item["tr"])
            if not norm_words:
                if words[-1] != "*":
                    words.append("*")
                continue
            w0 = len(words)
            words.extend(norm_words)
            item_word_ranges[int(item["idx"])] = (w0, len(words))
    if words[-1] != "*":
        words.append("*")

    if not item_word_ranges:
        return {}

    s0 = int(win_start_ms * (SAMPLE_RATE // 1000))
    s1 = min(int(waveform.shape[0]), int(win_end_ms * (SAMPLE_RATE // 1000)))
    if s1 - s0 < 640:
        return {}

    chunk = waveform[s0:s1].unsqueeze(0)
    with torch_mod.inference_mode():
        emission, _ = model(chunk.to(device))
    em_cpu = emission[0].detach().cpu()

    tokens = tokenizer(words)
    if sum(len(t) for t in tokens) >= int(em_cpu.shape[0]):
        return {}

    try:
        word_spans = aligner(em_cpu, tokens)
    except RuntimeError:
        return {}

    frame_ms = (float(chunk.shape[1]) / SAMPLE_RATE * 1000.0) / float(em_cpu.shape[0])
    out: dict[int, dict[str, Any]] = {}
    for idx, (w0, w1) in item_word_ranges.items():
        spans = [s for w in word_spans[w0:w1] for s in w]
        if not spans:
            continue
        raw_start = win_start_ms + round(spans[0].start * frame_ms)
        raw_end = win_start_ms + round(spans[-1].end * frame_ms)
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
    model = bundle.get_model(with_star=True).to(device)
    model.eval()
    tokenizer = bundle.get_tokenizer()
    aligner = bundle.get_aligner()
    print(f"[align-audio] loaded MMS_FA on {device}; processing {len(episodes)} episode(s)", flush=True)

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
        windows = build_windows(items)

        raw_by_idx: dict[int, dict[str, Any]] = {}
        all_cues: list[dict[str, Any]] = []
        for win in windows:
            all_cues.extend(win)
            raw_by_idx.update(align_window(win, waveform, audio_ms, model, tokenizer, aligner, device, torch))

        final_items: list[dict[str, Any]] = []
        for cue in all_cues:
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
    """Quick unit tests for Turkish normalization, window grouping, and monotonicity fallback."""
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
        {"idx": 3, "id": 13, "tr": "Dördüncü.", "cueStartMs": 15000, "cueEndMs": 17000},
    ]
    wins = build_windows(items)
    assert len(wins) == 2
    assert len(wins[0]) == 2 and len(wins[0][0]["items"]) == 2
    assert len(wins[1]) == 1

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
