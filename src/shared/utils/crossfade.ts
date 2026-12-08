import { requireRustCompute } from '../compute/rustCore.ts';

export function calculateFadeInVolume(targetVol: number, progress: number): number {
  return requireRustCompute().playback_fade_volume(targetVol, progress, 1);
}

export function calculateFadeOutVolume(startVol: number, progress: number): number {
  return requireRustCompute().playback_fade_volume(startVol, progress, 0);
}

export function shouldTriggerNearEndFade(
  currentTime: number,
  duration: number,
  crossfadeSec: number,
  isCrossfading: boolean,
  playback: { isPlaying: boolean; repeatOne: boolean; stopAtEnd: boolean } = {
    isPlaying: true,
    repeatOne: false,
    stopAtEnd: false,
  },
): boolean {
  return Boolean(
    requireRustCompute().playback_near_end_fade(
      currentTime,
      duration,
      crossfadeSec,
      Number(isCrossfading),
      Number(playback.isPlaying),
      Number(playback.repeatOne),
      Number(playback.stopAtEnd),
    ),
  );
}
