import type { MusicSource, WaveMood } from '../types/index.ts';
import type { WaveMethodScores } from '../types/wavePolicy.ts';
import type { WaveQualityEvent } from './waveQuality.ts';
import { openWaveModel } from '../compute/jsonCompute.ts';

export const WAVE_LEARNING_KEY = 'soso:wave-learning:v1';
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

function localStorageOrUndefined(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function createWaveLearning(storage = localStorageOrUndefined(), now = Date.now) {
  let saved: string | null | undefined;
  try {
    saved = storage?.getItem(WAVE_LEARNING_KEY);
  } catch {
    /* Unreadable local storage starts with an empty model. */
  }
  const model = openWaveModel('wave_learning', { saved, now: now() });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;

  const flush = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!storage || !dirty) return;
    try {
      const snapshot = model<string | null>('snapshot');
      if (snapshot !== null) storage.setItem(WAVE_LEARNING_KEY, snapshot);
      dirty = false;
    } catch {
      /* Disabled or full storage leaves learning in memory. */
    }
  };

  const schedule = (changed: boolean) => {
    if (!changed) return;
    dirty = true;
    if (storage && timer === undefined) timer = setTimeout(flush, 5000);
  };

  return {
    flush,
    sync(revision: number) {
      schedule(model<boolean>('sync', { revision }));
    },
    observe(event: WaveQualityEvent, revision: number) {
      schedule(model<boolean>('observe', { event, revision, now: now() }));
    },
    scores(mood: WaveMood, source: MusicSource, revision: number): WaveMethodScores | undefined {
      const { dirty, scores } = model<{ dirty: boolean; scores: WaveMethodScores | null }>(
        'scores',
        { mood, source, revision, now: now() },
      );
      schedule(dirty);
      return scores ?? undefined;
    },
  };
}
