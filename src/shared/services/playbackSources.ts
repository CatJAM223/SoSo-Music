import type { Track } from '../types/index.ts';
import { resolvePlayerStream } from './playerStreamResolution.ts';
import { readCachedPlayerCover, readCachedPlayerSource } from '../services/playerCachedSource';
import { BoundedMap, BoundedSet } from '../utils/boundedCache';
import { isYouTubeItemDisabled } from './youtubeAvailability.ts';
import { detectTrackSource } from '../utils/formatters';
import { emitYouTubeAccessIssue } from '../utils/youtubeAccessHint';
import {
  getYouTubeAudioAccessError,
  youtubeAudioAccessMessage,
} from '../utils/youtubeAudioAccessError';
import { platformBridge } from '../bridge/platformBridge';
import { audioCacheService } from './audioCacheService.ts';
import { offlineCacheService } from './offlineCacheService.ts';
import { emitToast } from '../context/ToastContext';
import { PlaybackLogger } from './playbackLogger.ts';
import { isPlayableDirectAudioUrl, isYouTubeAudioStreamUrl } from '../utils/audioUrlValidator';
import { STREAM_URL_MAX_AGE_MS } from '../context/audioTypes';
import { temporaryStreamFailure } from './mediaRecovery.ts';
import { getSafeAudioSourceLabel, type PlaybackSourceLoader } from './playbackSourceLoader.ts';
import type { PlaybackTasks } from './playbackTaskScope.ts';
import type { ValueRef } from './playbackBindings.ts';
import type { PlaybackDiagnostics } from '../utils/playbackDiagnostics.ts';
import type { createPlaybackState } from './playbackState.ts';
import type { createPlaybackRecovery } from './playbackRecoveryController.ts';

export function isPlayableStreamForTrack(url: string | null | undefined, track: Track): boolean {
  if (!isPlayableDirectAudioUrl(url)) return false;
  const isYouTubeStream = isYouTubeAudioStreamUrl(url);
  const source = detectTrackSource(track);
  if (source === 'youtube') return isYouTubeStream;
  if (source === 'soundcloud') return !isYouTubeStream;
  return true;
}

interface SourceOwner {
  audio: () => HTMLAudioElement | null;
  state: ReturnType<typeof createPlaybackState>;
  tasks: PlaybackTasks;
  media: PlaybackSourceLoader;
  diagnostics: PlaybackDiagnostics;
  recovery: Pick<ReturnType<typeof createPlaybackRecovery>, 'unavailable' | 'wait'>;
  isTransitioningTrackRef: ValueRef<boolean>;
}

export function createPlaybackSources(owner: SourceOwner) {
  const { state, tasks, media, diagnostics, recovery, isTransitioningTrackRef } = owner;
  const { setIsPlaying, setIsLoadingTrack, setCurrentTrack } = state;
  const { loadStreamIntoAudio, mainHlsRef } = media;
  const cache = {
    current: new BoundedMap<string, { url: string; timestamp: number }>(
      128,
      (entry) => entry.timestamp + STREAM_URL_MAX_AGE_MS,
    ),
  };
  const rejected = new BoundedSet<string>(128);
  function reject(track: Track) {
    rejected.add(String(track.id));
    cache.current.delete(String(track.id));
  }
  function remember(track: Track, url: string) {
    cache.current.set(String(track.id), { url, timestamp: Date.now() });
  }
  async function resolveMix(item: Track, preparation: AbortSignal) {
    const cached = await readCachedPlayerSource(item, {
      offlineUrl: (id) => offlineCacheService.getCachedTrackUrl(id, detectTrackSource(item)),
      memoryUrl: (id) => audioCacheService.getCachedBlobUrl(id),
      isCurrent: () => !preparation.aborted,
      signal: preparation,
    });
    if (preparation.aborted || cached.kind === 'stale') return '';
    if ('url' in cached) return cached.url;
    return resolvePlayerStream(
      item,
      { prefetch: true },
      preparation,
      (candidate, options, operationSignal) =>
        platformBridge.getFullStreamUrl(candidate, options, operationSignal),
    );
  }
  function mount() {
    return window.desktopAPI?.onYouTubeSessionReset?.(() => {
      for (const [id, entry] of cache.current) {
        if (id.startsWith('yt_') || isYouTubeAudioStreamUrl(entry.url)) cache.current.delete(id);
      }
    });
  }
  function freshUrl(track: Track) {
    const cached = cache.current.get(String(track.id));
    if (
      cached &&
      Date.now() - cached.timestamp < STREAM_URL_MAX_AGE_MS &&
      isPlayableStreamForTrack(cached.url, track)
    )
      return cached.url;
  }
  function prefetchTrackStream(targetTrack: Track) {
    if (!targetTrack.id || isYouTubeItemDisabled(targetTrack)) return;
    const audio = owner.audio();
    if (tasks.pending || !audio || audio.paused || audio.readyState < 3) return;
    audioCacheService.prefetchTrack(targetTrack, freshUrl(targetTrack));
  }
  function prioritize(track: Track) {
    audioCacheService.setPlaybackBuffering(
      true,
      rejected.has(String(track.id)) ? undefined : { trackId: track.id, signal: tasks.signal },
    );
  }
  async function load(
    audio: HTMLAudioElement,
    track: Track,
    startPosition: number,
    clickStartTime: number,
  ) {
    const currentRequestId = tasks.requestId;
    const isCurrent = () => currentRequestId === tasks.requestId && owner.audio() === audio;
    const effectiveSource = detectTrackSource(track);
    const isYouTube =
      effectiveSource === 'youtube' ||
      String(track.id).startsWith('yt_') ||
      Boolean(
        track.preview &&
        (track.preview.includes('youtube.com') || track.preview.includes('youtu.be')),
      );
    const cachedSource = await readCachedPlayerSource(track, {
      offlineUrl: (id) => offlineCacheService.getCachedTrackUrl(id, detectTrackSource(track)),
      memoryUrl: (id) => audioCacheService.getCachedBlobUrl(id),
      isCurrent,
      signal: tasks.signal,
    });
    if (!isCurrent() || cachedSource.kind === 'stale') return;
    if (cachedSource.kind === 'offline' || cachedSource.kind === 'memory') {
      diagnostics.sourceReady(cachedSource.kind === 'offline' ? 'local-cache' : 'memory-cache');
      if (cachedSource.kind === 'offline') {
        PlaybackLogger.info(
          `[Track:Cache] Hit offline storage for "${track.title}" in ${Date.now() - clickStartTime}ms`,
        );
        track = cachedSource.track;
      }
      loadStreamIntoAudio(audio, mainHlsRef, cachedSource.url, startPosition, false, track.id);
      // Start audio before touching artwork storage. A late reply belongs only to this request.
      if (cachedSource.kind === 'offline' || offlineCacheService.ownsUrl(cachedSource.url)) {
        void readCachedPlayerCover(track.id, {
          offlineCover: (id) =>
            offlineCacheService.getCachedCoverUrl(id, isCurrent, detectTrackSource(track)),
          isCurrent,
        }).then((cover) => {
          if (!cover || !isCurrent()) return;
          setCurrentTrack((current) => {
            if (!current || !isCurrent()) return current;
            return {
              ...current,
              cover_url: cover,
              album:
                current.album && typeof current.album === 'object'
                  ? { ...current.album, cover, cover_medium: cover }
                  : current.album,
            };
          });
        });
      }
      return;
    }
    if (navigator.onLine === false) {
      recovery.wait('network', track, startPosition);
      return;
    }
    const forceRefresh = rejected.has(String(track.id));
    if (forceRefresh) cache.current.delete(String(track.id));
    const cachedUrl = freshUrl(track);
    if (cachedUrl) {
      diagnostics.sourceReady('cached-url');
      PlaybackLogger.info(
        `[Track:Cache] Hit memory stream cache for "${track.title}" in ${Date.now() - clickStartTime}ms`,
      );
      loadStreamIntoAudio(audio, mainHlsRef, cachedUrl, startPosition, false, track.id);
      return;
    }
    // Resolve full high quality stream directly
    setIsLoadingTrack(true);
    PlaybackLogger.info(
      `[Track:Resolve] Requesting stream URL from platform bridge for "${track.title}" (source: ${effectiveSource}, id: ${track.id})...`,
    );
    resolvePlayerStream(
      { ...track, source: effectiveSource },
      { forceRefresh, allowSessionRecovery: true },
      tasks.signal,
      (item, options, signal) => platformBridge.getFullStreamUrl(item, options, signal),
    )
      .then((fullStreamUrl) => {
        if (!isCurrent()) return;
        const targetStreamUrl = isPlayableStreamForTrack(fullStreamUrl, track)
          ? fullStreamUrl
          : !isYouTube && isPlayableStreamForTrack(track.preview, track)
            ? track.preview
            : '';
        const resolveDuration = Date.now() - clickStartTime;
        if (!targetStreamUrl && navigator.onLine === false) {
          recovery.wait('network', track, startPosition);
          return;
        }
        if (targetStreamUrl) {
          diagnostics.sourceReady('resolved');
          PlaybackLogger.info(
            `[Track:Stream] Resolved stream URL for "${track.title}" in ${resolveDuration}ms (source: ${effectiveSource}): ${getSafeAudioSourceLabel(targetStreamUrl)}`,
          );
          remember(track, targetStreamUrl);
          if (isCurrent()) {
            loadStreamIntoAudio(audio, mainHlsRef, targetStreamUrl, startPosition, false, track.id);
          }
        } else {
          setIsLoadingTrack(false);
          PlaybackLogger.warn(
            `[Track:Stream] No playable stream URL returned for "${track.title}" after ${resolveDuration}ms (source: ${effectiveSource})`,
          );
          console.warn('[AudioContext] Stream URL not found for:', track.title);
          recovery.unavailable(track, currentRequestId);
        }
      })
      .catch((err) => {
        if (!isCurrent()) return;
        setIsLoadingTrack(false);
        const temporaryFailure = temporaryStreamFailure(err);
        PlaybackLogger.warn('[Track:Resolve] Stream lookup failed', {
          requestId: currentRequestId,
          trackId: track.id,
          source: effectiveSource,
          elapsedMs: Date.now() - clickStartTime,
          failure: temporaryFailure || getYouTubeAudioAccessError(err) || 'unavailable',
          error: err,
        });
        if (temporaryFailure || navigator.onLine === false) {
          recovery.wait(temporaryFailure || 'network', track, startPosition);
          return;
        }
        const accessError = getYouTubeAudioAccessError(err);
        if (accessError) {
          tasks.pending = false;
          isTransitioningTrackRef.current = false;
          tasks.needsResolve = true;
          state.transition('failed');
          diagnostics.failed(accessError);
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
          setIsPlaying(false);
          if (
            !emitYouTubeAccessIssue({ reason: accessError, source: 'track', trackId: track.id })
          ) {
            emitToast(youtubeAudioAccessMessage(accessError), 'warning', 6000);
          }
          return;
        }
        const fallback =
          !isYouTube && isPlayableStreamForTrack(track.preview, track) ? track.preview : '';
        if (fallback && isCurrent()) {
          loadStreamIntoAudio(audio, mainHlsRef, fallback, startPosition, false, track.id);
        } else {
          recovery.unavailable(track, currentRequestId);
        }
      });
  }

  return {
    resolveMix,
    mount,
    cache,
    rejected,
    reject,
    remember,
    prioritize,
    prefetchTrackStream,
    load,
  };
}
