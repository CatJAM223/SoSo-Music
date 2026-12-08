import { requireRustCompute } from '../compute/rustCore.ts';

/** Count media progress only when it is consistent with elapsed playback time. */
export function playedMediaDelta(
  previousPosition: number,
  currentPosition: number,
  elapsedSeconds: number,
  playbackRate: number,
  isPlaying: boolean,
  isSeeking: boolean,
): number {
  return requireRustCompute().playback_listened(
    previousPosition,
    currentPosition,
    elapsedSeconds,
    playbackRate,
    Number(isPlaying),
    Number(isSeeking),
  );
}
