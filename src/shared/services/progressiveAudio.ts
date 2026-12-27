import { watchAudioStartup } from '../utils/audioStartup.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import { cancelAudioStartupFade } from '../utils/audioVolume.ts';

interface ProgressiveAudioLoad {
  audio: HTMLAudioElement;
  url: string;
  trackId?: string | number;
  prepareOnly: boolean;
  signal?: AbortSignal;
  isStaleLoad: () => boolean;
  startSeekSeconds?: number;
  pendingSeeks: Map<HTMLAudioElement, () => void>;
  pendingStarts: Map<HTMLAudioElement, () => void>;
  onAttached: () => void;
  onSeek: () => void;
  onStarted: () => void;
  onFailure: (kind?: 'timeout') => void;
}
export function attachProgressiveAudio(load: ProgressiveAudioLoad) {
  const {
    audio,
    trackId,
    prepareOnly,
    signal,
    isStaleLoad,
    startSeekSeconds,
    pendingSeeks,
    pendingStarts,
  } = load;
  audio.src = load.url;
  load.onAttached();
  if (typeof startSeekSeconds === 'number' && startSeekSeconds > 0) {
    const seekTarget = startSeekSeconds;
    const clearSeek = () => {
      audio.removeEventListener('loadedmetadata', handleMetadata);
      audio.removeEventListener('canplay', handleMetadata);
      if (pendingSeeks.get(audio) === clearSeek) pendingSeeks.delete(audio);
    };
    const handleMetadata = () => {
      if (isStaleLoad()) {
        clearSeek();
        return;
      }
      try {
        audio.currentTime = Math.min(
          seekTarget,
          Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : seekTarget,
        );
        load.onSeek();
        clearSeek();
      } catch {
        /* The canplay event retries when metadata alone is insufficient. */
      }
    };
    audio.addEventListener('loadedmetadata', handleMetadata);
    audio.addEventListener('canplay', handleMetadata);
    pendingSeeks.set(audio, clearSeek);
    if (audio.readyState >= 1) handleMetadata();
  }
  if (prepareOnly) {
    audio.preload = 'auto';
    audio.load();
    return;
  }
  const clearStartup = () => {
    stopStartupWatch();
    audio.removeEventListener('playing', clearStartup);
    audio.removeEventListener('error', clearStartup);
    audio.removeEventListener('pause', clearStaleStartup);
    signal?.removeEventListener('abort', clearStartup);
    if (pendingStarts.get(audio) === clearStartup) pendingStarts.delete(audio);
  };
  const clearStaleStartup = () => {
    if (isStaleLoad()) clearStartup();
  };
  const stopStartupWatch = watchAudioStartup(
    audio,
    () => !isStaleLoad(),
    () => {
      clearStartup();
      PlaybackLogger.warn('[AudioPlayer:Progressive] No playback start after 8s', {
        trackId,
      });
      load.onFailure('timeout');
    },
    signal,
  );
  pendingStarts.set(audio, clearStartup);
  audio.addEventListener('playing', clearStartup, { once: true });
  audio.addEventListener('error', clearStartup, { once: true });
  audio.addEventListener('pause', clearStaleStartup);
  signal?.addEventListener('abort', clearStartup, { once: true });
  const playFailed = (error: unknown) => {
    if (isStaleLoad()) {
      clearStartup();
      return;
    }
    const aborted = (error as { name?: string })?.name === 'AbortError';
    // An unexpected abort of the current source still has a bounded startup deadline.
    if (aborted) return;
    clearStartup();
    cancelAudioStartupFade(audio);
    console.warn('Audio play notice:', error);
    load.onFailure();
  };
  try {
    const playPromise = audio.play();
    if (playPromise !== undefined)
      playPromise
        .then(() => {
          clearStartup();
          if (!isStaleLoad()) load.onStarted();
        })
        .catch(playFailed);
  } catch (error) {
    playFailed(error);
  }
}
