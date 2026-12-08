import { runRustCompute } from '../compute/rustCore.ts';

export type ProgressRecovery = 'nudge' | 'reload' | 'exhausted';
export interface ProgressSample {
  requestId: number;
  source: string;
  position: number;
  now: number;
  shouldProgress: boolean;
}

const RECOVERY = [null, 'nudge', 'reload', 'exhausted'] as const;
const PROGRESSING = 1;
const NEW_REQUEST = 2;
const NEW_SOURCE = 4;
const SAMPLE_BYTES = 20;

/** Forward media observations and keep signed URLs on the host. */
export class AudioProgressWatchdog {
  private requestId: number | undefined;
  private source = '';
  private state = new Uint8Array(0);

  suspend(): void {
    this.update(0, 0, 0);
  }

  observe(sample: ProgressSample): ProgressRecovery | null {
    let flags = sample.shouldProgress && sample.source ? PROGRESSING : 0;
    if (sample.requestId !== this.requestId) flags |= NEW_REQUEST;
    if (sample.source !== this.source) flags |= NEW_SOURCE;
    const recovery = this.update(flags, sample.position, sample.now);
    this.requestId = sample.requestId;
    this.source = sample.source;
    return recovery;
  }

  private update(flags: number, position: number, now: number): ProgressRecovery | null {
    const packet = new Uint8Array(SAMPLE_BYTES + this.state.length);
    const input = new DataView(packet.buffer);
    input.setUint32(0, flags, true);
    input.setFloat64(4, position, true);
    input.setFloat64(12, now, true);
    packet.set(this.state, SAMPLE_BYTES);
    const output = runRustCompute('audio_watchdog', packet);
    this.state = output.subarray(1);
    return RECOVERY[output[0]];
  }
}
