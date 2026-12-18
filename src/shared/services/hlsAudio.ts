import Hls from 'hls.js';
import { watchAudioStartup } from '../utils/audioStartup.ts';
import { HlsRecoveryBudget } from '../utils/hlsRecovery.ts';
import type { StreamResolveFailure } from '../utils/streamResolveError.ts';
import type { BufferedAudioSource } from '../utils/audioBuffer.ts';
import { PlaybackLogger } from './playbackLogger.ts';

interface HlsAudioLoad {
  audio: HTMLAudioElement;
  hls: Hls;
  slot: { current: Hls | null };
  url: string;
  trackId?: string | number;
  signal?: AbortSignal;
  prepareOnly: boolean;
  stale: () => boolean;
  onAttached?: (source: BufferedAudioSource) => void;
  onManifest: (current: () => boolean) => void;
  resumePosition: () => number;
  onFailure: (position: number, kind?: StreamResolveFailure) => void;
}

/** Only the instance still attached to this player may start or recover its stream. */
export function attachHlsAudio(load: HlsAudioLoad, watch = watchAudioStartup) {
  const { audio, hls, slot, trackId, signal } = load;
  const recoveryBudget = new HlsRecoveryBudget();
  slot.current = hls;
  let closed = false;
  const current = () => !closed && slot.current === hls && !signal?.aborted && !load.stale();
  const fail = (failure?: StreamResolveFailure) => {
    if (!current()) return;
    closed = true;
    // Detaching MediaSource can reset currentTime, even when destroy throws.
    const position = load.resumePosition();
    stopWatch();
    try {
      hls.destroy();
    } catch {
      PlaybackLogger.warn('[AudioPlayer:HLS] Cleanup failed during source recovery');
    }
    if (slot.current !== hls) return;
    slot.current = null;
    if (!signal?.aborted && !load.stale()) load.onFailure(position, failure);
  };

  const stopWatch = load.prepareOnly
    ? () => {}
    : watch(
        audio,
        current,
        () => {
          PlaybackLogger.warn('[AudioPlayer:HLS] Startup deadline expired', {
            trackId,
            readyState: audio.readyState,
          });
          fail('timeout');
        },
        signal,
      );
  hls.on(Hls.Events.DESTROYING, () => {
    closed = true;
    stopWatch();
  });
  hls.on(Hls.Events.MEDIA_ATTACHED, () => {
    if (current()) load.onAttached?.({ audio, url: audio.src });
  });
  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    if (current()) load.onManifest(current);
  });
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (!current()) return;
    PlaybackLogger.warn('[AudioPlayer:HLS] Source loading error', {
      trackId,
      type: data.type,
      details: data.details,
      fatal: data.fatal,
      status: data.response?.code,
      readyState: audio.readyState,
    });
    if (!data.fatal) return;
    const kind =
      data.type === Hls.ErrorTypes.NETWORK_ERROR
        ? 'network'
        : data.type === Hls.ErrorTypes.MEDIA_ERROR
          ? 'media'
          : 'other';
    // startLoad() cannot repair a rejected/expired master manifest.
    if (
      kind === 'network' &&
      (data.details === 'manifestLoadError' ||
        data.details === 'manifestLoadTimeOut' ||
        data.response?.code === 401 ||
        data.response?.code === 403 ||
        data.response?.code === 429)
    ) {
      fail(data.response?.code === 429 ? 'rate-limit' : 'network');
      return;
    }
    const action = recoveryBudget.next(kind);
    try {
      if (action === 'reload') hls.startLoad();
      else if (action === 'recover') hls.recoverMediaError();
      else fail(kind === 'network' ? 'network' : undefined);
    } catch {
      PlaybackLogger.warn('[AudioPlayer:HLS] Recovery failed; refreshing the stream');
      fail(kind === 'network' ? 'network' : undefined);
    }
  });

  try {
    hls.attachMedia(audio);
    if (current()) hls.loadSource(load.url);
  } catch {
    fail();
  }
}
