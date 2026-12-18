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
  push(samples: Float32Array) {
    for (let i = 0; i < samples.length && this.index < this.frames.length; i++) {
      const sample = samples[i],
        delta = sample - this.prev;
      this.squares += sample * sample;
      this.changes += delta * delta;
      this.prev = sample;
      if (++this.count === 480) {
        const amplitude = Math.sqrt(this.squares / 480);
        if (amplitude > 0.002) {
          this.active++;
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
    return { seconds, bpm, energy: Math.max(0, Math.min(1, energy)) };
  }
}
