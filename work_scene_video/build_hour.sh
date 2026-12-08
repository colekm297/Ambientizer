#!/usr/bin/env bash
# Concat-copy the 120 s tile 30x to 3600 s, mux with Desert Dusk 1-hour FLAC (AAC 320k),
# and cut a 60 s preview spanning the 110..170 s seam.
set -euo pipefail

REPO="/Users/colemonroe/Projects/Ambientizer"
WORK="$REPO/work_scene_video"
LOG="$REPO/logs/scene_video_build_hour.log"
TILE="$WORK/tile_120s.mp4"
AUDIO="$REPO/grow/renders/Desert Dusk - 1 hour.flac"
HOUR_OUT="$WORK/desert_dusk_hour_scene.mp4"
PREVIEW_OUT="$WORK/preview_60s.mp4"
CONCAT_LIST="$WORK/.concat_30x.txt"

mkdir -p "$REPO/logs" "$WORK"
: > "$LOG"
log() {
  echo "$*" | tee -a "$LOG"
}
fmt_mib() { awk -v n="$1" 'BEGIN { printf "%.2f MiB", n / 1048576 }'; }
fmt_gb()  { awk -v n="$1" 'BEGIN { printf "%.3f GB", n / 1e9 }'; }
fmt_gib() { awk -v n="$1" 'BEGIN { printf "%.2f GiB", n / 1073741824 }'; }

cleanup() {
  rm -f "$CONCAT_LIST"
}
trap cleanup EXIT

if [[ ! -f "$TILE" ]]; then
  echo "ERROR: missing tile $TILE" >&2
  exit 1
fi
if [[ ! -f "$AUDIO" ]]; then
  echo "ERROR: missing audio $AUDIO" >&2
  exit 1
fi

# Disk space guard: must stay >= 40 GB free after writing outputs.
TILE_BYTES=$(stat -f%z "$TILE")
# one continuous encode at crf 24 measured ~405 MB/hour video (12-08); budget 1.2 GB with audio
EST_BYTES=1200000000
AVAIL_KB=$(df -k "$REPO" | awk 'NR==2 {print $4}')
AVAIL_BYTES=$(( AVAIL_KB * 1024 ))
MIN_FREE_BYTES=40000000000 # 40 GB

log "Tile size: $TILE_BYTES bytes ($(fmt_mib "$TILE_BYTES"))"
log "Estimated hour+preview: $(fmt_gb "$EST_BYTES")"
log "Disk free before build: $(fmt_gb "$AVAIL_BYTES") ($(fmt_gib "$AVAIL_BYTES"))"

if (( EST_BYTES >= 3000000000 )); then
  log "ERROR: estimated hour output ($EST_BYTES bytes) exceeds 3 GB limit" >&2
  exit 1
fi
if (( AVAIL_BYTES - EST_BYTES < MIN_FREE_BYTES )); then
  log "ERROR: disk free would drop below 40 GB" >&2
  exit 1
fi

# One continuous encode of the tile looped 30x: copying the tile 30x puts an IDR keyframe at every
# 120 s wrap, and that keyframe jumps 0.9 vs 0.15 between normal frames at any quantizer (measured 12-08).
# Intra-refresh with a single IDR at 0:00 has no keyframe pulses at all.
log "Encoding tile x30 (continuous, intra-refresh crf 24) + AAC 320k audio -> $HOUR_OUT"
ffmpeg -y -v warning -threads "${HEAVY_THREADS:-4}" \
  -stream_loop 29 -i "$TILE" \
  -i "$AUDIO" \
  -map 0:v:0 -map 1:a:0 \
  -c:v libx264 -preset medium -crf 24 -x264-params intra-refresh=1:keyint=120 \
  -pix_fmt yuv420p -colorspace bt709 -color_primaries bt709 -color_trc bt709 \
  -c:a aac -b:a 320k -ar 48000 -ac 2 \
  -t 3600 \
  -movflags +faststart \
  "$HOUR_OUT" 2>&1 | tee -a "$LOG"

log "Cutting 60 s seam preview (110..170 s) -> $PREVIEW_OUT"
ffmpeg -y -v warning \
  -ss 110 -i "$HOUR_OUT" -t 60 \
  -c:v libx264 -preset medium -crf 20 -pix_fmt yuv420p -c:a copy \
  -movflags +faststart \
  "$PREVIEW_OUT" 2>&1 | tee -a "$LOG"

HOUR_BYTES=$(stat -f%z "$HOUR_OUT")
PREV_BYTES=$(stat -f%z "$PREVIEW_OUT")
AVAIL_AFTER_KB=$(df -k "$REPO" | awk 'NR==2 {print $4}')
AVAIL_AFTER_BYTES=$(( AVAIL_AFTER_KB * 1024 ))

log "Hour master: $HOUR_OUT ($HOUR_BYTES bytes, $(fmt_mib "$HOUR_BYTES"), $(fmt_gb "$HOUR_BYTES"))"
log "Preview 60s: $PREVIEW_OUT ($PREV_BYTES bytes, $(fmt_mib "$PREV_BYTES"))"
log "Disk free after build: $(fmt_gb "$AVAIL_AFTER_BYTES") ($(fmt_gib "$AVAIL_AFTER_BYTES"))"

if (( HOUR_BYTES >= 3000000000 )); then
  log "ERROR: hour master exceeded 3 GB ($HOUR_BYTES bytes)" >&2
  exit 1
fi
if (( AVAIL_AFTER_BYTES < MIN_FREE_BYTES )); then
  log "ERROR: disk free dropped below 40 GB ($AVAIL_AFTER_BYTES bytes)" >&2
  exit 1
fi
