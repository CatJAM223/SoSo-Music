import type { Track, StreamResolveOptions } from '../types/index.ts';
import { recoverPlayerStream } from './playerStreamResolution.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import { detectTrackSource } from '../utils/formatters.ts';
import { isCurrentPlaybackRequest } from '../utils/playbackRecovery.ts';
import { isCachedAudioDecodeError } from '../utils/cachedAudioFailure.ts';
import { getStreamResolveFailure, type StreamResolveFailure } from '../utils/streamResolveError.ts';
import { StreamResolveTimeoutError } from '../utils/streamResolveDeadline.ts';
import {
  getYouTubeAudioAccessError,
  youtubeAudioAccessMessage,
  type YouTubeAudioAccessError,
} from '../utils/youtubeAudioAccessError.ts';

interface MediaRecoveryOwner {
  read: () => {
    audio: HTMLAudioElement | null;
    track: Track | null;
    requestId: number;
    pending: boolean;
    position: number | null;
    signal: AbortSignal;
  };
  clearStall: () => void;
  isCached: (track: Track, url: string) => boolean;
  discardDamaged: (track: Track, url: string) => void;
  reject: (track: Track) => void;
  describe: (url: string) => string;
  warn: (message: string, duration: number) => void;
  resolve: (track: Track, options: StreamResolveOptions, signal?: AbortSignal) => Promise<string>;
  isPlayable: (url: string, track: Track) => boolean;
  setLoading: (loading: boolean) => void;
  setResolving: (pending: boolean) => void;
  load: (track: Track, url: string, position?: number) => void;
  preview: (track: Track, url: string, position: number | undefined, failed: () => void) => void;
  wait: (kind: StreamResolveFailure, track: Track, position?: number) => void;
  unavailable: (track: Track | null, requestId: number) => void;
  stopForAccess: (reason: YouTubeAudioAccessError, track: Track) => boolean;
}

function getAudioItag(source: string) {
  try {
    const url = new URL(source);
    const itag = Number(url.searchParams.get('itag') || url.pathname.match(/\/itag\/(\d+)/)?.[1]);
    return Number.isInteger(itag) && itag > 0 ? itag : undefined;
  } catch {
    return undefined;
  }
}

export function temporaryStreamFailure(error: unknown) {
  return (
    getStreamResolveFailure(error) ||
    (error instanceof StreamResolveTimeoutError ? 'timeout' : null)
  );
}

/** Retry the same recording before falling back to the queue. A refreshed URL keeps the retry budget. */
export function createMediaRecovery(owner: MediaRecoveryOwner) {
  let attempts = 0;
  let lastError: {
    requestId: number;
    source: string;
    code: number | null;
    handledAt: number;
  } | null = null;
  function reset() {
    attempts = 0;
    lastError = null;
  }
  function remember(requestId: number, source: string, code: number | null) {
    lastError = { requestId, source, code, handledAt: Date.now() };
  }

  function renew(
    track: Track,
    position: number | undefined,
    options: StreamResolveOptions,
    allowPreview: boolean,
  ) {
    const { requestId, signal, audio } = owner.read();
    const current = () => {
      const next = owner.read();
      return (
        !signal.aborted &&
        next.audio === audio &&
        isCurrentPlaybackRequest(requestId, next.requestId, track.id, next.track?.id)
      );
    };
    const unavailable = () => {
      if (current()) owner.unavailable(track, requestId);
    };
    const resolved = () => {
      owner.setResolving(false);
      owner.setLoading(false);
    };
    owner.setResolving(true);
    void recoverPlayerStream(
      {
        track: { ...track, source: detectTrackSource(track) },
        options,
        signal,
        allowPreview,
      },
      {
        resolve: owner.resolve,
        isCurrent: current,
        isPlayable: owner.isPlayable,
        resolved,
        load(url) {
          lastError = null;
          owner.load(track, url, position);
        },
        preview: (url) => owner.preview(track, url, position, unavailable),
        unavailable,
        failed(error) {
          if (!current()) return;
          resolved();
          const temporary = temporaryStreamFailure(error);
          if (temporary || navigator.onLine === false) {
            owner.wait(temporary || 'network', track, position);
            return;
          }
          const access = getYouTubeAudioAccessError(error);
          if (!access) return unavailable();
          if (!owner.stopForAccess(access, track))
            owner.warn(youtubeAudioAccessMessage(access), 6000);
        },
      },
    );
  }

  function handle(
    audio: HTMLAudioElement,
    failedLoad?: Event | true,
    resumePosition?: number,
    temporaryFailure?: StreamResolveFailure,
  ) {
    const { audio: active, pending, track, requestId, position } = owner.read();
    if (active !== audio || pending) return;
    if (failedLoad !== true && failedLoad && !audio.error) return;
    owner.clearStall();
    if (
      failedLoad !== true &&
      (!audio.getAttribute('src') ||
        !audio.src ||
        audio.error?.message?.includes('Empty src attribute') ||
        (audio.error?.code === 4 && (!audio.currentSrc || audio.src.endsWith('index.html'))))
    )
      return;

    const cached = track && owner.isCached(track, audio.src);
    const damaged = cached && isCachedAudioDecodeError(audio.error);
    if (track && navigator.onLine === false && !damaged) {
      owner.wait('network', track, resumePosition ?? audio.currentTime);
      return;
    }
    const code = audio.error?.code ?? null;
    const source = audio.currentSrc || audio.src;
    const interrupted = resumePosition ?? (position || audio.currentTime);
    const resumeAt = Number.isFinite(interrupted) && interrupted > 0 ? interrupted : undefined;
    if (
      lastError?.requestId === requestId &&
      lastError.source === source &&
      lastError.code === code &&
      Date.now() - lastError.handledAt < 500
    )
      return;
    remember(requestId, source, code);
    if (track) owner.reject(track);
    const labels: Record<number, string> = {
      1: 'MEDIA_ERR_ABORTED',
      2: 'MEDIA_ERR_NETWORK',
      3: 'MEDIA_ERR_DECODE',
      4: 'MEDIA_ERR_SRC_NOT_SUPPORTED',
    };
    const reason = code ? labels[code] || 'CODE_' + code : 'UNKNOWN';
    PlaybackLogger.error(
      `[AudioPlayer:Error] HTML5 error on "${track?.title || 'Unknown'}": ${reason} (${code || 0})${audio.error?.message ? ' - ' + audio.error.message : ''}, src=${owner.describe(source)}`,
    );
    owner.setLoading(false);
    if (track && cached) {
      if (damaged) owner.discardDamaged(track, audio.src);
      attempts = 0;
      if (navigator.onLine === false) return owner.wait('network', track, resumeAt);
      owner.warn(
        damaged
          ? 'Офлайн кэш повреждён, подключаемся к онлайн потоку...'
          : 'Не удалось запустить скачанный трек. Пробуем онлайн поток...',
        3000,
      );
      return renew(track, resumeAt, { forceRefresh: true, allowSessionRecovery: true }, false);
    }
    const youtube = track && detectTrackSource(track) === 'youtube';
    if (track && attempts < (youtube ? 2 : 1)) {
      attempts++;
      owner.setLoading(true);
      if (attempts > 1) owner.warn('Пробуем другой формат этого трека...', 3000);
      return renew(
        track,
        resumeAt,
        {
          forceRefresh: true,
          allowSessionRecovery: true,
          preferAlternateFormat:
            (!!youtube && attempts > 1) || detectTrackSource(track) === 'soundcloud',
          excludeItag: youtube && attempts > 1 ? getAudioItag(source) : undefined,
        },
        !youtube,
      );
    }
    const recoverable = temporaryFailure || (code === 2 ? 'network' : null);
    if (track && recoverable) return owner.wait(recoverable, track, resumeAt);
    owner.unavailable(track, requestId);
  }
  return {
    handle,
    reset,
    remember,
    failed: (requestId: number) => lastError?.requestId === requestId,
  };
}
