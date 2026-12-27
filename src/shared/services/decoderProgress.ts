import type { AudioProgressWatchdog } from '../utils/audioProgressWatchdog.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import { hasAudioBufferHeadroom, type BufferedAudioSource } from '../utils/audioBuffer.ts';

interface DecoderWatch {
  watchdog: AudioProgressWatchdog;
  isCurrent: () => boolean;
  read: () => {
    requestId: number;
    trackId?: string | number;
    source: BufferedAudioSource | null;
    playing: boolean;
  };
  reload: (position: number) => void;
  exhausted: () => void;
}
export function watchDecoderProgress(audio: HTMLAudioElement, watch: DecoderWatch) {
  let progressTimer: ReturnType<typeof setTimeout> | null = null;
  let progressNudge: {
    requestId: number;
    source: string;
    target: number;
  } | null = null;
  let assigningProgressNudge = false;
  const ownsProgressNudge = () => {
    if (
      progressNudge &&
      progressNudge.requestId === watch.read().requestId &&
      progressNudge.source === (audio.currentSrc || audio.src) &&
      (assigningProgressNudge || Math.abs(audio.currentTime - progressNudge.target) <= 0.01)
    )
      return true;
    progressNudge = null;
    return false;
  };
  const clearProgressWatch = () => {
    if (progressTimer !== null) clearTimeout(progressTimer);
    progressTimer = null;
    progressNudge = null;
    watch.watchdog.suspend();
  };
  const scheduleProgressWatch = () => {
    if (
      progressTimer !== null ||
      !watch.isCurrent() ||
      audio.paused ||
      audio.ended ||
      (audio.seeking && !ownsProgressNudge()) ||
      audio.playbackRate <= 0
    )
      return;
    progressTimer = setTimeout(() => {
      progressTimer = null;
      if (!watch.isCurrent()) return;
      const state = watch.read();
      const source = audio.currentSrc || audio.src;
      const owned = state.source;
      const ownsNudge = ownsProgressNudge();
      const shouldProgress =
        state.playing &&
        !audio.paused &&
        !audio.ended &&
        (!audio.seeking || ownsNudge) &&
        audio.playbackRate > 0 &&
        owned?.audio === audio &&
        owned.url === source &&
        (ownsNudge ||
          (audio.readyState >= 3 &&
            (!Number.isFinite(audio.duration) || audio.duration - audio.currentTime >= 0.5) &&
            hasAudioBufferHeadroom(audio, 0.5)));
      const action = watch.watchdog.observe({
        requestId: state.requestId,
        source,
        position: audio.currentTime,
        now: performance.now(),
        shouldProgress,
      });
      if (action) {
        PlaybackLogger.warn('[AudioPlayer:DecoderStall] Buffered playback stopped progressing', {
          requestId: state.requestId,
          trackId: state.trackId,
          action,
          position: Math.round(audio.currentTime),
        });
        if (action === 'nudge') {
          progressNudge = {
            requestId: state.requestId,
            source,
            target: audio.currentTime + 0.001,
          };
          try {
            assigningProgressNudge = true;
            audio.currentTime = progressNudge.target;
            // Media clocks can quantize the assigned seek position.
            if (progressNudge) progressNudge.target = audio.currentTime;
          } catch {
            progressNudge = null;
            watch.reload(audio.currentTime);
          } finally {
            assigningProgressNudge = false;
          }
        } else if (action === 'reload') {
          progressNudge = null;
          watch.reload(audio.currentTime);
        } else {
          watch.exhausted();
        }
      }
      scheduleProgressWatch();
    }, 1000);
  };
  const handleProgressPause = () => {
    if (audio.paused || audio.ended) clearProgressWatch();
  };
  const handleProgressSeek = () => {
    if (ownsProgressNudge()) scheduleProgressWatch();
    else clearProgressWatch();
  };
  const handleProgressReset = () => clearProgressWatch();
  const handleProgressSeeked = () => {
    progressNudge = null;
    scheduleProgressWatch();
  };
  const handleProgressRate = () => {
    clearProgressWatch();
    scheduleProgressWatch();
  };
  const progressStarts = ['play', 'playing'];
  progressStarts.forEach((event) => audio.addEventListener(event, scheduleProgressWatch));
  audio.addEventListener('pause', handleProgressPause);
  audio.addEventListener('ended', handleProgressPause);
  audio.addEventListener('seeking', handleProgressSeek);
  audio.addEventListener('seeked', handleProgressSeeked);
  audio.addEventListener('loadstart', handleProgressReset);
  audio.addEventListener('emptied', handleProgressReset);
  audio.addEventListener('ratechange', handleProgressRate);
  scheduleProgressWatch();
  return {
    reset: clearProgressWatch,
    dispose() {
      clearProgressWatch();
      progressStarts.forEach((event) => audio.removeEventListener(event, scheduleProgressWatch));
      audio.removeEventListener('pause', handleProgressPause);
      audio.removeEventListener('ended', handleProgressPause);
      audio.removeEventListener('seeking', handleProgressSeek);
      audio.removeEventListener('seeked', handleProgressSeeked);
      audio.removeEventListener('loadstart', handleProgressReset);
      audio.removeEventListener('emptied', handleProgressReset);
      audio.removeEventListener('ratechange', handleProgressRate);
    },
  };
}
