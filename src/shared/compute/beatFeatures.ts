// 10 ms energy envelopes. Keep onset strengths only, never raw samples.
export class BeatFeatures {
  private frames = new Float32Array(3600);
  private index = 0;
  private baseline = 0;
  private brightness = 0;
  private active = 0;
  private prev = 0;
  private count = 0;
  private squares = 0;
  private changes = 0;
  private low = 0;
  private upper = 0;
  private bassPower = 0;
  private midPower = 0;
  private highPower = 0;
  private levels = new Uint32Array(81);
  push(samples: Float32Array) {
    for (let i = 0; i < samples.length && this.index < this.frames.length; i++) {
      const sample = samples[i],
        delta = sample - this.prev;
      // 48 kHz mono. Approximate bands below 180 Hz, 180–3500 Hz and above.
      this.low += 0.02329 * (sample - this.low);
      this.upper += 0.36755 * (sample - this.upper);
      this.bassPower += this.low * this.low;
      this.midPower += (this.upper - this.low) ** 2;
      this.highPower += (sample - this.upper) ** 2;
      this.squares += sample * sample;
      this.changes += delta * delta;
      this.prev = sample;
      if (++this.count === 480) {
        const amplitude = Math.sqrt(this.squares / 480);
        if (amplitude > 0.002) {
          this.active++;
          this.levels[Math.max(0, Math.min(80, Math.round(-20 * Math.log10(amplitude))))]++;
          this.brightness += Math.min(1, Math.sqrt(this.changes / this.squares) * 3);
        }
        this.frames[this.index++] = Math.max(
          0,
          (amplitude - this.baseline) / (amplitude + this.baseline + 0.004),
        );
        this.baseline = 0.65 * this.baseline + 0.35 * amplitude;
        this.squares = this.changes = this.count = 0;
      }
    }
  }
  read() {
    if (this.active < 150 || this.index < 1200) return;
    let hits = 0,
      peak = 0,
      bpm = 0,
      power = 0,
      last = -10;
    for (let i = 1; i < this.index; i++) {
      const x = this.frames[i];
      power += x * x;
      if (x > 0.21 && i - last >= 10) {
        hits++;
        last = i;
      }
    }
    for (let lag = 31; lag <= 100; lag++) {
      let sum = 0;
      for (let i = lag; i < this.index; i++) sum += this.frames[i] * this.frames[i - lag];
      if (sum > peak) {
        peak = sum;
        bpm = Math.round(6000 / lag);
      }
    }
    const confidence = peak / Math.max(0.001, power);
    if (confidence < 0.15 || hits < 6) bpm = 0;
    const seconds = this.index / 100;
    const energy =
      0.44 * Math.min(1, hits / seconds / 4) +
      (0.32 * this.brightness) / this.active +
      0.24 * (bpm ? Math.min(1, (bpm - 50) / 115) : 0);
    const quantile = (p: number) => {
      let n = 0;
      for (let i = 0; i < this.levels.length; i++)
        if ((n += this.levels[i]) >= this.active * p) return i;
      return 80;
    };
    const total = Math.max(1e-9, this.bassPower + this.midPower + this.highPower);
    const bass = this.bassPower / total,
      mid = this.midPower / total,
      treble = this.highPower / total;
    const rhythm = bpm ? Math.min(1, confidence) : 0;
    // Weak timbral hint only. Instruments and vocals share the mid band.
    const instrumentalHint = Math.max(0, Math.min(1, 0.5 + 0.35 * (0.5 - mid) + 0.15 * rhythm));
    return {
      seconds,
      bpm,
      energy: Math.max(0, Math.min(1, energy)),
      bass,
      brightness: this.brightness / this.active,
      rhythm,
      dynamicRangeDb: quantile(0.9) - quantile(0.1),
      mid,
      treble,
      instrumentalHint,
    };
  }
}
