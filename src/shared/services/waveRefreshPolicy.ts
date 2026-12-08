import { runJsonCompute } from '../compute/jsonCompute.ts';
import { encodeQueueId } from '../compute/queuePolicy.ts';
import type { WavePlaybackReason } from '../utils/waveFeedback.ts';
import type { Track } from '../types/index.ts';

export const WAVE_REFRESH_COOLDOWN_MS = 60_000;
export const WAVE_REFRESH_PENDING_LIMIT = 50;
export const WAVE_FULL_REFRESH_EXPERIMENT_KEY = 'soso:wave-full-refresh-experiment:v1';
export const WAVE_FULL_REFRESH_REPLACEMENTS = 3;

export function fullWaveRefreshEnabled(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    return (storage ?? globalThis.localStorage)?.getItem(WAVE_FULL_REFRESH_EXPERIMENT_KEY) === '1';
  } catch {
    return false;
  }
}

export function fullWaveRefreshSlots(
  queue: readonly Track[],
  currentIndex: number,
  announcedIndex: number,
  experiment: boolean,
): number[] {
  return runJsonCompute<number[]>('wave_refresh', {
    op: 'slots',
    wave: queue.map((track) => track.queueEntryRole === 'wave'),
    current: currentIndex,
    announced: announcedIndex,
    experiment,
    pending_limit: WAVE_REFRESH_PENDING_LIMIT,
    replacements: WAVE_FULL_REFRESH_REPLACEMENTS,
  });
}

export function createWaveRefreshPolicy(now: () => number = Date.now) {
  let state: unknown;
  return {
    observe(id: string | number, seconds: number, duration: number, reason: WavePlaybackReason) {
      const response = runJsonCompute<{ state: unknown; refresh: boolean }>('wave_refresh', {
        op: 'observe',
        state,
        visit: {
          id: encodeQueueId(String(id)),
          seconds,
          duration,
          reason,
          now: now(),
          cooldown: WAVE_REFRESH_COOLDOWN_MS,
        },
      });
      state = response.state;
      return response.refresh;
    },
    accept() {
      state = runJsonCompute('wave_refresh', { op: 'accept', state });
    },
    reset() {
      state = undefined;
    },
  };
}
