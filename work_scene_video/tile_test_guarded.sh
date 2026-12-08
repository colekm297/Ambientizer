#!/bin/zsh
# Full-length tile test outside the heavy-job lock (Chief Ops 12-07): nice 19; stops if swap > 12 GB,
# disk < 40 GB free, or a Music Studio take starts recording.
cd ~/Projects/Ambientizer
T0=$(date +%s)
nice -n 19 node work_scene_video/render_tile.mjs > logs/scene_tile_fulltest.log 2>&1 &
R=$!
while kill -0 $R 2>/dev/null; do
  sw=$(sysctl -n vm.swapusage | awk '{gsub("M","",$6); print int($6)}')
  free=$(df -g / | tail -1 | awk '{print $4}')
  rec=$(curl -s -m 3 http://127.0.0.1:8786/api/record/duplex/status | grep -o '"state": "[a-z]*"' | cut -d'"' -f4)
  if [ "$sw" -gt 12288 ] || [ "$free" -lt 40 ] || { [ -n "$rec" ] && [ "$rec" != idle ]; }; then
    echo "$(date) YIELD swap=${sw}M free=${free}G rec=$rec; stopping test"; pkill -TERM -P $R; kill -TERM $R; wait $R; exit 2
  fi
  sleep 15
done
wait $R; rc=$?
echo "$(date) render_tile exit $rc after $(( $(date +%s) - T0 ))s"
exit $rc
