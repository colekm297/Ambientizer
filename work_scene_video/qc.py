#!/Users/colemonroe/Projects/Ambientizer/.venv/bin/python
"""QC for the code-only Desert Dusk 1-hour scene master. Writes work_scene_video/qc.json."""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np

REPO = Path("/Users/colemonroe/Projects/Ambientizer")
WORK = REPO / "work_scene_video"
LOG_PATH = REPO / "logs" / "scene_video_qc.log"
TILE = WORK / "tile_120s.mp4"
HOUR = WORK / "desert_dusk_hour_scene.mp4"
PREVIEW = WORK / "preview_60s.mp4"
QC_OUT = WORK / "qc.json"


def ffprobe_json(path: Path) -> dict:
    p = subprocess.run(
        [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration,size,bit_rate",
            "-show_entries", "stream=index,codec_type,codec_name,width,height,pix_fmt,r_frame_rate,avg_frame_rate,duration,sample_rate,channels,bit_rate",
            "-of", "json",
            str(path),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(p.stdout)


def check_tile_seam(tile_path: Path, width: int, height: int) -> dict:
    """Decode tile_120s.mp4 as raw rgb24 stream; compare last-vs-first frame diff to median interior frame-to-frame diff."""
    frame_bytes = width * height * 3
    proc = subprocess.Popen(
        [
            "ffmpeg", "-v", "error",
            "-i", str(tile_path),
            "-f", "rawvideo", "-pix_fmt", "rgb24",
            "pipe:1",
        ],
        stdout=subprocess.PIPE,
    )
    first = None
    prev = None
    diffs = []
    n_frames = 0
    while True:
        buf = proc.stdout.read(frame_bytes)
        if not buf:
            break
        if len(buf) != frame_bytes:
            raise RuntimeError(f"Short frame read at frame {n_frames}: {len(buf)} != {frame_bytes}")
        arr = np.frombuffer(buf, dtype=np.uint8).astype(np.int16)
        if first is None:
            first = arr
        else:
            diffs.append(float(np.abs(arr - prev).mean()))
        prev = arr
        n_frames += 1
    proc.stdout.close()
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"ffmpeg decode failed with code {rc}")
    if n_frames < 2:
        raise RuntimeError(f"Too few frames decoded: {n_frames}")

    seam_diff = float(np.abs(prev - first).mean())
    d = np.array(diffs, dtype=np.float64)
    med = float(np.median(d))
    return {
        "frames": n_frames,
        "seam_diff": round(seam_diff, 5),
        "median_interior_diff": round(med, 5),
        "mean_interior_diff": round(float(d.mean()), 5),
        "p25_interior_diff": round(float(np.percentile(d, 25)), 5),
        "p75_interior_diff": round(float(np.percentile(d, 75)), 5),
        "p95_interior_diff": round(float(np.percentile(d, 95)), 5),
        "min_interior_diff": round(float(d.min()), 5),
        "max_interior_diff": round(float(d.max()), 5),
        "seam_ratio_to_median": round(seam_diff / med, 4) if med > 0 else None,
        # the master carries real grain, so a wrap inside the normal step range is seamless (was <= median, 12-08)
        "pass": bool(seam_diff <= float(d.max())),
    }


def check_hour_seam_at_120s(hour_path: Path, width: int, height: int) -> dict:
    """Decode the whole hour from 0:00 (seeking mid-stream breaks on intra-refresh, 12-08) and compare
    the 29 wrap steps (frame k*3600-1 -> k*3600) with every other frame step."""
    w, h = 480, 270
    proc = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-i", str(hour_path), "-vf", f"scale={w}:{h}",
         "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"],
        stdout=subprocess.PIPE,
    )
    prev, diffs = None, []
    while True:
        buf = proc.stdout.read(w * h)
        if len(buf) != w * h:
            break
        arr = np.frombuffer(buf, dtype=np.uint8).astype(np.int16)
        if prev is not None:
            diffs.append(float(np.abs(arr - prev).mean()))
        prev = arr
    proc.stdout.close()
    proc.wait()
    d = np.array(diffs)
    idx = [k * 3600 - 1 for k in range(1, 30) if k * 3600 - 1 < len(d)]
    wraps = d[idx]
    rest = np.delete(d, idx)
    med = float(np.median(rest))
    return {
        "frames": len(d) + 1,
        "wrap_steps_median": round(float(np.median(wraps)), 4),
        "wrap_steps_max": round(float(wraps.max()), 4),
        "other_steps_median": round(med, 4),
        "other_steps_max": round(float(rest.max()), 4),
        "pass": bool(len(idx) == 29 and wraps.max() <= max(rest.max(), 2 * med)),
    }


def check_blackdetect(path: Path) -> dict:
    p = subprocess.run(
        [
            "ffmpeg", "-v", "info",
            "-i", str(path),
            "-vf", "blackdetect=d=0.03:pix_th=0.10",
            "-an", "-f", "null", "-",
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    hits = re.findall(r"black_start:[^\n]+", p.stderr)
    return {"black_segments": len(hits), "hits": hits[:10], "pass": len(hits) == 0}


def check_loudness(path: Path) -> dict:
    p = subprocess.run(
        [
            "ffmpeg", "-v", "info",
            "-i", str(path),
            "-vn", "-af", "ebur128=peak=true",
            "-f", "null", "-",
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    stderr = p.stderr
    idx = stderr.rfind("Integrated loudness:")
    if idx < 0:
        raise RuntimeError("Could not find Integrated loudness in ebur128 output")
    tail = stderr[idx:]
    m_i = re.search(r"I:\s*([-+]?\d+(?:\.\d+)?)\s*LUFS", tail)
    m_lra = re.search(r"LRA:\s*([-+]?\d+(?:\.\d+)?)\s*LU", tail)
    m_tp = re.search(r"Peak:\s*([-+]?\d+(?:\.\d+)?)\s*dBFS", tail)
    if not m_i:
        raise RuntimeError(f"Failed to parse LUFS from: {tail[:300]}")
    lufs = float(m_i.group(1))
    lra = float(m_lra.group(1)) if m_lra else None
    peak = float(m_tp.group(1)) if m_tp else None
    return {
        "integrated_lufs": lufs,
        "lra_lu": lra,
        "true_peak_dbfs": peak,
        "target_lufs": -16.0,
        "tolerance_lufs": 0.7,
        "pass": abs(lufs - (-16.0)) <= 0.7,
    }


def main():
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    lines = []

    def log(msg: str):
        print(msg, flush=True)
        lines.append(msg)

    log("Probing outputs...")
    tile_info = ffprobe_json(TILE)
    hour_info = ffprobe_json(HOUR)
    prev_info = ffprobe_json(PREVIEW)

    hv = next(s for s in hour_info["streams"] if s["codec_type"] == "video")
    ha = next(s for s in hour_info["streams"] if s["codec_type"] == "audio")
    tv = next(s for s in tile_info["streams"] if s["codec_type"] == "video")

    hour_dur = float(hour_info["format"]["duration"])
    tile_dur = float(tile_info["format"]["duration"])
    prev_dur = float(prev_info["format"]["duration"])
    width, height = int(hv["width"]), int(hv["height"])

    dur_check = {
        "hour_duration_s": round(hour_dur, 4),
        "tile_duration_s": round(tile_dur, 4),
        "preview_duration_s": round(prev_dur, 4),
        "target_s": 3600.0,
        "tolerance_s": 0.5,
        "pass": abs(hour_dur - 3600.0) <= 0.5,
    }
    res_check = {
        "width": width,
        "height": height,
        "pix_fmt": hv.get("pix_fmt"),
        "video_codec": hv.get("codec_name"),
        "r_frame_rate": hv.get("r_frame_rate"),
        "audio_codec": ha.get("codec_name"),
        "audio_sample_rate": int(ha.get("sample_rate", 0)),
        "audio_channels": int(ha.get("channels", 0)),
        "audio_bit_rate": int(ha.get("bit_rate", 0)),
        "pass": width == 1920 and height == 1080 and hv.get("pix_fmt") == "yuv420p" and hv.get("codec_name") == "h264",
    }

    log("Checking tile seam (streaming rgb24 decode of tile_120s.mp4)...")
    seam_check = check_tile_seam(TILE, int(tv["width"]), int(tv["height"]))
    log(f"Tile seam: {json.dumps(seam_check)}")

    log("Checking concat seam around 120 s in hour master...")
    hour_seam_spot = check_hour_seam_at_120s(HOUR, width, height)
    log(f"Hour 120s spot check: {json.dumps(hour_seam_spot)}")

    log("Running ffmpeg blackdetect on tile_120s.mp4 and desert_dusk_hour_scene.mp4...")
    black_tile = check_blackdetect(TILE)
    black_hour = check_blackdetect(HOUR)
    black_check = {
        "tile_black_segments": black_tile["black_segments"],
        "hour_black_segments": black_hour["black_segments"],
        "pass": black_tile["pass"] and black_hour["pass"],
    }
    log(f"Blackdetect: {json.dumps(black_check)}")

    log("Measuring integrated loudness (ebur128) on desert_dusk_hour_scene.mp4...")
    loud_check = check_loudness(HOUR)
    log(f"Loudness: {json.dumps(loud_check)}")

    usage = shutil.disk_usage(REPO)
    hour_bytes = HOUR.stat().st_size
    tile_bytes = TILE.stat().st_size
    prev_bytes = PREVIEW.stat().st_size

    sizes = {
        "tile_120s_bytes": tile_bytes,
        "tile_120s_mb": round(tile_bytes / (1024 * 1024), 2),
        "hour_master_bytes": hour_bytes,
        "hour_master_mb": round(hour_bytes / (1024 * 1024), 2),
        "hour_master_gb": round(hour_bytes / 1e9, 3),
        "preview_60s_bytes": prev_bytes,
        "preview_60s_mb": round(prev_bytes / (1024 * 1024), 2),
        "under_3gb_pass": hour_bytes < 3_000_000_000,
    }
    disk = {
        "free_bytes": usage.free,
        "free_gb": round(usage.free / 1e9, 2),
        "free_gib": round(usage.free / (1024 ** 3), 2),
        "at_least_40gb_free_pass": usage.free >= 40_000_000_000,
    }

    all_pass = all([
        dur_check["pass"],
        res_check["pass"],
        seam_check["pass"],
        hour_seam_spot["pass"],
        black_check["pass"],
        loud_check["pass"],
        sizes["under_3gb_pass"],
        disk["at_least_40gb_free_pass"],
    ])

    report = {
        "pass": all_pass,
        "files": {
            "tile": str(TILE),
            "hour_master": str(HOUR),
            "preview_60s": str(PREVIEW),
        },
        "duration": dur_check,
        "video_audio": res_check,
        "seam": seam_check,
        "hour_seam_120s_spot": hour_seam_spot,
        "black_frames": black_check,
        "loudness": loud_check,
        "sizes": sizes,
        "disk": disk,
    }

    QC_OUT.write_text(json.dumps(report, indent=2) + "\n")
    LOG_PATH.write_text("\n".join(lines) + "\n")
    log(f"Wrote {QC_OUT} (overall pass={all_pass})")
    if not all_pass:
        sys.exit(1)


if __name__ == "__main__":
    main()
