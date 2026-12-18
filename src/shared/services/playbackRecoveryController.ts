import type { Track } from '../types/index.ts';
import type { StreamResolveFailure } from '../utils/streamResolveError.ts';
import {
  shouldHaltPlaybackOnConsecutiveErrors,
  isCurrentPlaybackRequest,
} from '../utils/playbackRecovery.ts';
import { detectTrackSource } from '../utils/formatters.ts';
import { PlaybackLogger } from './playbackLogger.ts';

interface RecoveryOwner {
  read: () => {
    requestId: number;
    intent: number;
    track: Track | null;
    snippet: boolean;
    prepareOnly: boolean;
    audio: HTMLAudioElement | null;
  };
  suspend: (kind: StreamResolveFailure, track: Track, position?: number) => number;
  issue: (kind: StreamResolveFailure, autoResume: boolean) => void;
  retry: (track: Track, position: number, prepareOnly: boolean) => void;
  isPlayable: (url: string, track: Track) => boolean;
  preview: (track: Track, failed: () => void) => void;
  canAdvance: () => boolean;
  stop: (reason: 'unavailable' | 'consecutive-errors') => void;
  notify: (message: string, level: 'error' | 'warning', duration: number) => void;
  schedule: (request: number, callback: () => void) => void;
  next: () => void;
}

const delays = [2000, 5000];
const rateLimitDelays = [10000, 30000];

/** A temporary outage preserves the recording. Only definitive failures can advance the queue. */
export function createPlaybackRecovery(owner: RecoveryOwner) {
  let attempts = 0;
  let consecutive = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: {
    requestId: number;
    trackId: string;
    intent: number;
    position: number;
    prepareOnly: boolean;
  } | null = null;

  function cancel() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    pending = null;
  }
  function retry() {
    const { requestId, track, intent, snippet } = owner.read();
    if (
      !pending ||
      !track ||
      snippet ||
      navigator.onLine === false ||
      attempts >= delays.length ||
      pending.requestId !== requestId ||
      pending.intent !== intent ||
      pending.trackId !== String(track.id)
    )
      return;
    const { position, prepareOnly } = pending;
    cancel();
    attempts++;
    PlaybackLogger.info('[Playback:Recovery] Retrying same recording', {
      requestId,
      trackId: track.id,
      attempt: attempts,
      position: Math.round(position),
    });
    owner.retry(track, position, prepareOnly);
  }
  function mount() {
    window.addEventListener('online', retry);
    return () => {
      window.removeEventListener('online', retry);
      cancel();
    };
  }
  function begin(automatic: boolean) {
    cancel();
    if (!automatic) attempts = 0;
    return attempts;
  }
  function playing() {
    const count = attempts;
    begin(false);
    consecutive = 0;
    return count;
  }
  function wait(kind: StreamResolveFailure, track: Track, position?: number) {
    cancel();
    const resumeAt = owner.suspend(kind, track, position);
    // Suspending releases the failed source and advances the playback request.
    const { requestId, intent, prepareOnly } = owner.read();
    pending = { requestId, intent, prepareOnly, trackId: String(track.id), position: resumeAt };
    const delay = (kind === 'rate-limit' ? rateLimitDelays : delays)[attempts];
    owner.issue(kind, delay !== undefined);
    PlaybackLogger.warn('[Playback:Recovery] Waiting for source/network', {
      trackId: track.id,
      reason: kind,
      position: Math.round(resumeAt),
      attempt: attempts,
    });
    if (navigator.onLine !== false && delay !== undefined) timer = setTimeout(retry, delay);
  }

  function unavailable(track: Track | null, requestId: number) {
    const current = () => {
      const state = owner.read();
      return isCurrentPlaybackRequest(requestId, state.requestId, track?.id, state.track?.id);
    };
    if (!current()) return;
    if (track && navigator.onLine === false) return wait('network', track);
    if (shouldHaltPlaybackOnConsecutiveErrors(++consecutive)) {
      owner.stop('consecutive-errors');
      owner.notify(
        'Не удалось воспроизвести несколько треков подряд. Проверьте подключение к сети.',
        'error',
        4000,
      );
      return;
    }
    const skip = () => {
      if (!current()) return;
      const advance = owner.canAdvance();
      owner.stop('unavailable');
      const message = track
        ? `Трек «${track.title}» недоступен${advance ? '. Включаем следующий...' : '.'}`
        : `Не удалось воспроизвести трек${advance ? '. Переключаем...' : '.'}`;
      owner.notify(message, 'warning', 3000);
      if (advance)
        owner.schedule(requestId, () => {
          if (current()) owner.next();
        });
    };
    if (
      track &&
      detectTrackSource(track) !== 'youtube' &&
      owner.isPlayable(track.preview, track) &&
      owner.read().audio?.src !== track.preview
    )
      owner.preview(track, skip);
    else skip();
  }
  return { mount, begin, playing, cancel, wait, unavailable };
}
