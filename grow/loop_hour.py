# loop_hour.py: one Grow take looped to the hour, the same audio construction as build_release.py steps 1 and 1b
# (natural head, 40 s acrossfade cell, cell tiles, 6 s fade out, one linear gain to -16 LUFS capped at -1 dBTP).
# Usage: ../.venv/bin/python loop_hour.py <take.wav> <out.wav>
import math, subprocess, sys, os, tempfile
import numpy as np, soundfile as sf
SRC, OUT = sys.argv[1], sys.argv[2]
XFADE, TOTAL, LUFS = 40, 3600.0, -16.0
T = tempfile.mkdtemp(dir=os.path.dirname(os.path.abspath(OUT)), prefix=".loop_")
def sh(a): subprocess.run(a, check=True)
src_dur = sf.info(SRC).frames / sf.info(SRC).samplerate; cell_dur = src_dur - XFADE
big, cell, head = f"{T}/big.wav", f"{T}/cell.wav", f"{T}/head.wav"
sh(["ffmpeg","-y","-v","error","-i",SRC,"-i",SRC,"-filter_complex",f"[0:a][1:a]acrossfade=d={XFADE}:c1=tri:c2=tri[a]","-map","[a]","-c:a","pcm_s16le",big])
sh(["ffmpeg","-y","-v","error","-ss",str(cell_dur),"-t",str(cell_dur),"-i",big,"-c:a","pcm_s16le",cell])
sh(["ffmpeg","-y","-v","error","-t",str(cell_dur),"-i",SRC,"-c:a","pcm_s16le",head])
d, sr = sf.read(cell); m = d.mean(axis=1) if d.ndim > 1 else d
edge, p999 = abs(m[0]-m[-1]), np.percentile(np.abs(np.diff(m)), 99.9)
print(f"src {src_dur:.1f}s cell {cell_dur:.1f}s seam {edge:.5f} vs p99.9 {p999:.5f} -> {'CLEAN' if edge < p999 else 'FAIL'}", flush=True)
if edge >= p999: sys.exit("seam FAILED")
n = math.ceil((TOTAL - cell_dur) / cell_dur)
with open(f"{T}/list.txt","w") as fh: fh.write(f"file '{head}'\n" + f"file '{cell}'\n" * n)
raw = f"{T}/raw.wav"
sh(["ffmpeg","-y","-v","error","-f","concat","-safe","0","-i",f"{T}/list.txt","-af",f"afade=t=in:st=0:d=1,afade=t=out:st={TOTAL-6}:d=6","-t",str(TOTAL),"-c:a","pcm_s16le",raw])
def measure(p):
    e = subprocess.run(["ffmpeg","-v","info","-i",p,"-af","ebur128=peak=true","-f","null","-"],capture_output=True,text=True).stderr
    t = e[e.rfind("Integrated loudness"):]
    return float(t.split("I:")[1].split("LUFS")[0]), float(t.split("Peak:")[1].split("dBFS")[0])
I0, P0 = measure(raw); g = min(LUFS - I0, -1.0 - P0)
sh(["ffmpeg","-y","-v","error","-i",raw,"-af",f"volume={g:.2f}dB","-c:a","pcm_s24le",OUT])
I1, P1 = measure(OUT)
print(f"loudness {I0:.1f} -> {I1:.1f} LUFS, peak {P1:.1f} dBTP, gain {g:+.2f} dB, length {sf.info(OUT).frames/sf.info(OUT).samplerate:.1f}s")
for f in os.listdir(T): os.remove(f"{T}/{f}")
os.rmdir(T)
