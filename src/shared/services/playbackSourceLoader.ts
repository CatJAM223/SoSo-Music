import Hls from 'hls.js';
import type { Track } from '../types/index.ts';
import type { BufferedAudioSource } from '../utils/audioBuffer.ts';
import { watchAudioStartup, type AudioLoadOwner } from '../utils/audioStartup';
import { armAudioStartupFade, cancelAudioStartupFade } from '../utils/audioVolume';
import { detectTrackSource, toDesktopMediaUrl } from '../utils/formatters';
import { isPlayableDirectAudioUrl } from '../utils/audioUrlValidator';
import { logger } from '../utils/logger';
import type { StreamResolveFailure } from '../utils/streamResolveError';
import { audioCacheService, AudioCacheService } from './audioCacheService.ts';
import { attachHlsAudio } from './hlsAudio.ts';
import { attachProgressiveAudio } from './progressiveAudio.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import type { PlaybackEngineDependencies, ValueRef } from './playbackBindings.ts';
import type { createPlaybackState } from './playbackState.ts';
import type { PlaybackTasks } from './playbackTaskScope.ts';

export function getSafeAudioSourceLabel(source: string): string {
  if (!source) return '<empty>';
  if (source.startsWith('blob:')) return 'blob:<redacted>';
  if (source.startsWith(toDesktopMediaUrl('media://temporary/'))) return '<temporary audio>';
  try {
    const url = new URL(source);
    const path = url.hostname.endsWith('googlevideo.com') ? '/videoplayback' : url.pathname;
    const itag = url.searchParams.get('itag');
    return `${url.origin}${path}${itag ? ` (itag=${itag})` : ''}`;
  } catch {
    return '<non-http audio source>';
  }
}

interface LoaderOwner {
  bindings: () => Pick<
    PlaybackEngineDependencies,
    'audioRef' | 'volumeRef' | 'isMutedRef' | 'crossfadeDurationRef'
  >;
  state: ReturnType<typeof createPlaybackState>;
  tasks: PlaybackTasks;
  isTransitioningTrackRef: ValueRef<boolean>;
  fadeIn: (audio: HTMLAudioElement, seconds: number) => void;
  fail: (failedLoad?: true, position?: number, failure?: StreamResolveFailure) => void;
}
export type PlaybackSourceLoader = ReturnType<typeof createPlaybackSourceLoader>;

export function createPlaybackSourceLoader(owner: LoaderOwner) {
  const { state, tasks, fail, isTransitioningTrackRef } = owner;
  const { setIsPlaying, setIsLoadingTrack, setBufferedRanges } = state;
  const mainHlsRef: ValueRef<Hls | null> = { current: null };
  const media = {
    mainHlsRef,
    pendingSeeks: new Map<HTMLAudioElement, () => void>(),
    pendingStarts: new Map<HTMLAudioElement, () => void>(),
    pendingPosition: state.getSnapshot().currentTrack ? state.getSnapshot().currentTime : null,
    lastPosition: state.getSnapshot().currentTime,
    bufferedSource: null as BufferedAudioSource | null,
    resetBuffer() {
      media.bufferedSource = null;
      setBufferedRanges((prev) => (prev.length ? [] : prev));
    },
    dispose() {
      for (const cleanup of media.pendingSeeks.values()) cleanup();
      for (const cleanup of media.pendingStarts.values()) cleanup();
      mainHlsRef.current?.destroy();
      mainHlsRef.current = null;
    },
  };
  function playFallback(
    track: Track,
    url: string,
    position: number | undefined,
    failed: () => void,
  ) {
    const audio = owner.bindings().audioRef.current;
    if (!audio) return;
    tasks.pending = false;
    if (tasks.prepareOnly) {
      loadStreamIntoAudio(audio, mainHlsRef, url, position, false, track.id, true);
      return;
    }
    const loadId = tasks.nextLoad();
    mainHlsRef.current?.destroy();
    mainHlsRef.current = null;
    audio.pause();
    media.resetBuffer();
    audio.src = url;
    media.bufferedSource = { audio, url: audio.src };
    const current = () => owner.bindings().audioRef.current === audio && tasks.loadId === loadId;
    audio.play().then(
      () => {
        if (!current()) return;
        setIsPlaying(true);
        setIsLoadingTrack(false);
      },
      () => {
        if (current()) failed();
      },
    );
  }
  function currentVolume() {
    const { isMutedRef, volumeRef } = owner.bindings();
    return isMutedRef.current ? 0 : volumeRef.current;
  }
  const armTrackStartupFade = (audio: HTMLAudioElement, startPosition = 0) => {
    const track = state.getSnapshot().currentTrack;
    if (startPosition > 0 || !track || detectTrackSource(track) !== 'youtube') return false;
    armAudioStartupFade(audio, currentVolume());
    return true;
  };

  // Load stream into audio with HLS / Progressive fallback and full local cache
  const loadStreamIntoAudio = (
    audio: HTMLAudioElement,
    hlsRef: ValueRef<Hls | null>,
    streamUrl: string,
    startSeekSeconds?: number,
    isSnippet: boolean = false,
    trackId?: string | number,
    bypassMemoryBlob: boolean = false,
    loadOwner?: AudioLoadOwner,
  ) => {
    if (loadOwner && (loadOwner.signal.aborted || !loadOwner.isCurrent())) return;
    media.pendingSeeks.get(audio)?.();
    media.pendingStarts.get(audio)?.();
    if (!isSnippet) {
      tasks.pending = false;
      media.resetBuffer();
    }
    const loadId = isSnippet ? null : tasks.nextLoad();
    const prepareOnly = !isSnippet && tasks.prepareOnly;
    const isStaleLoad = () =>
      (loadId !== null && loadId !== tasks.loadId) ||
      !!loadOwner?.signal.aborted ||
      (loadOwner !== undefined && !loadOwner.isCurrent());
    cancelAudioStartupFade(audio);
    const preparePlaybackVolume = (crossfadeSeconds: number) => {
      if (
        !isSnippet &&
        !prepareOnly &&
        crossfadeSeconds <= 0 &&
        armTrackStartupFade(audio, startSeekSeconds)
      )
        return;
      const volume = currentVolume();
      audio.volume = !isSnippet && crossfadeSeconds > 0 ? 0 : volume;
    };
    const handlePlaybackStarted = (crossfadeSeconds: number) => {
      if (isStaleLoad()) return;
      if (isSnippet) {
        audio.volume = currentVolume();
      } else {
        setIsPlaying(true);
        setIsLoadingTrack(false);
        owner.fadeIn(audio, crossfadeSeconds);
      }
    };
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    if (!streamUrl || !streamUrl.trim() || !isPlayableDirectAudioUrl(streamUrl)) {
      if (streamUrl && streamUrl.trim()) {
        PlaybackLogger.warn(
          `[AudioContext] Refused to load non-audio URL into HTML5 audio: ${getSafeAudioSourceLabel(streamUrl)}`,
        );
        console.warn(
          '[AudioContext] Refused to load non-audio URL:',
          getSafeAudioSourceLabel(streamUrl),
        );
      }
      if (isSnippet) loadOwner?.onFailure();
      else fail();
      return;
    }
    // Cleanly pause existing playback before swapping sources to avoid demuxer abort/format errors
    try {
      audio.pause();
    } catch (e) {}
    if (prepareOnly) {
      setIsLoadingTrack(true);
      const prepareSignal = tasks.signal;
      const ready = () => {
        if (!isStaleLoad()) {
          setIsLoadingTrack(false);
          state.transition('paused');
        }
        cleanup();
      };
      const cleanup = () => {
        stopWatch();
        audio.removeEventListener('canplay', ready);
        audio.removeEventListener('error', cleanup);
        prepareSignal.removeEventListener('abort', cleanup);
        if (media.pendingStarts.get(audio) === cleanup) media.pendingStarts.delete(audio);
      };
      const stopWatch = watchAudioStartup(
        audio,
        () => !isStaleLoad(),
        () => {
          cleanup();
          fail(true, startSeekSeconds || 0, 'timeout');
        },
        prepareSignal,
      );
      media.pendingStarts.set(audio, cleanup);
      audio.addEventListener('canplay', ready);
      audio.addEventListener('error', cleanup);
      prepareSignal.addEventListener('abort', cleanup, { once: true });
    }
    const isHls = AudioCacheService.isHlsUrl(streamUrl);
    PlaybackLogger.info(
      `[AudioPlayer:Load] Loading ${isHls ? 'HLS' : 'Progressive'} audio stream (id: ${trackId || 'unknown'})...`,
    );
    if (isHls && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 45,
        maxMaxBufferLength: 90,
        maxBufferSize: 16 * 1024 * 1024,
        backBufferLength: 15,
        startPosition:
          typeof startSeekSeconds === 'number' && startSeekSeconds > 0 ? startSeekSeconds : -1,
      });
      attachHlsAudio({
        audio,
        hls,
        slot: hlsRef,
        url: streamUrl,
        trackId,
        prepareOnly,
        signal: loadOwner?.signal ?? (isSnippet ? undefined : tasks.signal),
        stale: isStaleLoad,
        onAttached: isSnippet
          ? undefined
          : (source) => {
              media.bufferedSource = source;
            },
        resumePosition: () =>
          isSnippet ? audio.currentTime : media.pendingPosition || audio.currentTime,
        onFailure: (position, failure) => {
          if (isSnippet) {
            audio.pause();
            loadOwner?.onFailure(failure);
          } else fail(true, position, failure);
        },
        onManifest: (current) => {
          if (typeof startSeekSeconds === 'number' && startSeekSeconds > 0) {
            try {
              audio.currentTime = Math.min(
                startSeekSeconds,
                Number.isFinite(audio.duration) && audio.duration > 0
                  ? audio.duration
                  : startSeekSeconds,
              );
              if (!isSnippet) media.pendingPosition = null;
            } catch (error) {
              logger.debug('[AudioContext] HLS initial seek notice:', error);
            }
          }
          const crossfadeSeconds = owner.bindings().crossfadeDurationRef.current;
          preparePlaybackVolume(crossfadeSeconds);
          if (prepareOnly) return;
          const playFailed = (error: unknown) => {
            if (!current()) return;
            cancelAudioStartupFade(audio);
            const aborted = (error as { name?: string })?.name === 'AbortError';
            if (isSnippet) {
              if (!aborted) loadOwner?.onFailure();
              return;
            }
            isTransitioningTrackRef.current = false;
            setIsLoadingTrack(false);
            if (!aborted) fail();
          };
          try {
            void audio.play().then(() => {
              if (current()) handlePlaybackStarted(crossfadeSeconds);
            }, playFailed);
          } catch (error) {
            playFailed(error);
          }
        },
      });
    } else {
      const cachedUrl =
        trackId && !bypassMemoryBlob ? audioCacheService.getCachedBlobUrl(trackId) : null;
      const effectivePlayUrl = cachedUrl || streamUrl;
      const crossfadeSeconds = owner.bindings().crossfadeDurationRef.current;
      attachProgressiveAudio({
        audio,
        url: effectivePlayUrl,
        trackId,
        prepareOnly,
        startSeekSeconds,
        signal: loadOwner?.signal ?? (isSnippet ? undefined : tasks.signal),
        isStaleLoad,
        pendingSeeks: media.pendingSeeks,
        pendingStarts: media.pendingStarts,
        onAttached() {
          if (!isSnippet) media.bufferedSource = { audio, url: audio.src };
          if (!isSnippet)
            audioCacheService.setPinnedUrl(
              audioCacheService.ownsUrl(effectivePlayUrl) ? effectivePlayUrl : null,
            );
          preparePlaybackVolume(crossfadeSeconds);
        },
        onSeek() {
          if (!isSnippet) media.pendingPosition = null;
        },
        onStarted: () => handlePlaybackStarted(crossfadeSeconds),
        onFailure(kind) {
          if (isSnippet) {
            loadOwner?.onFailure(kind);
            return;
          }
          if (kind === 'timeout') {
            fail(true, media.pendingPosition || audio.currentTime, kind);
            return;
          }
          isTransitioningTrackRef.current = false;
          setIsLoadingTrack(false);
          fail();
        },
      });
    }
  };

  return Object.assign(media, { armTrackStartupFade, loadStreamIntoAudio, playFallback });
}
