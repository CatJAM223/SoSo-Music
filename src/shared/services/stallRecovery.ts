import type { Track } from '../types/index.ts';
import { isCurrentPlaybackRequest } from '../utils/playbackRecovery.ts';
import { PlaybackLogger } from './playbackLogger.ts';

const STALL_TIMEOUT_MS = 8000;

/** Recheck a buffering stream after a quiet interval. One timer belongs to one player. */
export function createStallRecovery(
  read: () => { requestId: number; track: Track | null },
  recover: (position: number) => void,
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  function cancel() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }
  function schedule(audio: HTMLAudioElement) {
    if (timer !== null || audio.paused) return;
    const { requestId, track } = read();
    const source = audio.currentSrc || audio.src;
    if (!track || !source) return;
    const trackId = track.id;
    const start = audio.currentTime;
    timer = setTimeout(() => {
      timer = null;
      const current = read();
      if (
        !isCurrentPlaybackRequest(requestId, current.requestId, trackId, current.track?.id) ||
        (audio.currentSrc || audio.src) !== source ||
        audio.paused ||
        audio.readyState >= 3
      )
        return;
      if (audio.currentTime > start + 0.25) {
        schedule(audio);
        return;
      }
      PlaybackLogger.warn('[AudioPlayer:Stalled] No playable data after 8s', {
        requestId,
        trackId,
      });
      recover(audio.currentTime);
    }, STALL_TIMEOUT_MS);
  }
  return { schedule, cancel };
}
