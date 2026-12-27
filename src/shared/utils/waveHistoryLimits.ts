import type { Track } from '../types/index.ts';

/** Song cooldown is broader than the short artist-spacing window. */
export const WAVE_HISTORY_LIMIT = 300;
export const WAVE_HISTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const WAVE_EXCLUSION_LIMIT = 4096;
export const WAVE_HIDDEN_ARTIST_LIMIT = 64;
export const WAVE_ARTIST_KEY_LIMIT = 128;
export const WAVE_ARTIST_FEEDBACK_LIMIT = 100;
export const WAVE_ARTIST_FEEDBACK_KEY_LIMIT = 500;
const NEARBY_WAVE_EXCLUSIONS = 50;

/** Numeric SoundCloud IDs and their prefixed catalog representation refer to the same track. */
export function waveExclusionKey(id: Track['id']): string {
  return String(id).replace(/^sc_(?=\d+$)/, '');
}

export function waveExclusions(
  queue: readonly Track[],
  currentIndex: number,
  recent: readonly Track[],
  seed?: Track,
  unavailable: readonly string[] = [],
): string[] {
  const ids = new Set<string>();
  const add = (track: Track | undefined) => {
    if (!track || (typeof track.id === 'number' && !Number.isFinite(track.id))) return;
    const id = waveExclusionKey(track.id);
    if (id && id.length <= 128) ids.add(id);
  };
  add(seed);
  const start = Math.max(0, currentIndex);
  const close = Math.min(queue.length, start + NEARBY_WAVE_EXCLUSIONS + 1);
  for (let i = start; i < close; i++) add(queue[i]);
  for (const id of unavailable) {
    if (ids.size >= WAVE_EXCLUSION_LIMIT) break;
    ids.add(id);
  }
  for (let i = recent.length - 1; i >= 0 && ids.size < WAVE_EXCLUSION_LIMIT; i--) add(recent[i]);
  for (let i = close; i < queue.length && ids.size < WAVE_EXCLUSION_LIMIT; i++) add(queue[i]);
  for (let i = start - 1; i >= 0 && ids.size < WAVE_EXCLUSION_LIMIT; i--) add(queue[i]);
  return [...ids];
}
