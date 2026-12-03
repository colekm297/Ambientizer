// AudioWorklet processor for Keep that: captures mono PCM into 1024-sample chunks with exact audio-clock timestamps.
class SingRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 1024;
    this.buf = new Float32Array(this.size);
    this.off = 0;
  }
  process(inputs) {
    const inp = inputs[0];
    if (!inp || !inp.length || !inp[0].length) return true;
    const ch = inp.length, n = inp[0].length;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < ch; c++) s += inp[c][i];
      this.buf[this.off++] = s / ch;
      if (this.off >= this.size) {
        const out = this.buf;
        this.buf = new Float32Array(this.size);
        this.off = 0;
        this.port.postMessage({ samples: out, endTime: currentTime + (i + 1) / sampleRate }, [out.buffer]);
      }
    }
    return true;
  }
}
registerProcessor('sing-ring', SingRingProcessor);
