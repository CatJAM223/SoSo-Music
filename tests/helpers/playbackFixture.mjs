import { availableQueueIndex } from '../../src/shared/services/youtubeAvailability.ts';
import { WaveQualityEpisode } from '../../src/shared/services/waveQuality.ts';
import { BoundedMap, BoundedSet } from '../../src/shared/utils/boundedCache.ts';
import { playbackEngineRuntime } from './playbackEngineRuntime.mjs';
import * as urls from '../../src/shared/utils/audioUrlValidator.ts';
import * as volume from '../../src/shared/utils/audioVolume.ts';
import * as buffering from '../../src/shared/utils/audioBuffer.ts';
import * as listening from '../../src/shared/utils/listeningTime.ts';
import * as recovery from '../../src/shared/utils/playbackRecovery.ts';
import * as fade from '../../src/shared/utils/crossfade.ts';
import * as shuffle from '../../src/shared/utils/shuffleCycle.ts';
import * as queueEntries from '../../src/shared/utils/queueEntry.ts';
import { AudioProgressWatchdog } from '../../src/shared/utils/audioProgressWatchdog.ts';
import * as queueOrder from '../../src/shared/utils/playbackQueueOrder.ts';
import * as playbackIntent from '../../src/shared/utils/playbackIntent.ts';
import * as networkFailures from '../../src/shared/utils/streamResolveError.ts';
import * as access from '../../src/shared/utils/youtubeAudioAccessError.ts';
import * as tastePolicy from '../../src/shared/utils/tastePolicy.ts';
import { HlsRecoveryBudget } from '../../src/shared/utils/hlsRecovery.ts';

import { AudioCacheService } from '../../src/shared/services/audioCacheService.ts';
import { AudioCrossfade } from '../../src/shared/services/audioCrossfade.ts';
import { TrackVolumeNormalization } from '../../src/shared/services/trackVolumeNormalization.ts';
import { StreamResolveTimeoutError } from '../../src/shared/utils/streamResolveDeadline.ts';

const noop = () => {};
const ref = (current) => ({ current });
export const track = (id) => ({
  id: 'yt_' + id,
  title: id,
  duration: 120,
  source: 'youtube',
  artist: { name: 'Fixture' },
  album: {},
});
export class FixtureAudio extends EventTarget {
  src = '';
  currentTime = 0;
  duration = 120;
  readyState = 0;
  paused = true;
  ended = false;
  error = null;
  seeking = false;
  playbackRate = 1;
  volume = 0.8;
  muted = false;
  plays = 0;
  buffered = { length: 0 };
  get currentSrc() {
    return this.src;
  }
  play() {
    this.plays++;
    return this.playResult?.() ?? Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {}
  getAttribute(key) {
    return key === 'src' ? this.src : null;
  }
  removeAttribute(key) {
    if (key === 'src') this.src = '';
  }
}
export function fixture({
  resolve = async () => 'https://rr1.googlevideo.com/videoplayback?itag=140',
  queue = [track('one'), track('two')],
  shuffled = false,
  initialPlayback = null,
  native = false,
  realCrossfade = false,
  realDeadline = false,
  cacheService = null,
  offline = {},
  availability,
  now = () => performance.now(),
} = {}) {
  const nativeLoads = [],
    nativePlans = [],
    statistics = [],
    qualityEvents = [];
  let nativeListener;
  const transport = {
    addListener: async (_, listener) => {
      nativeListener = listener;
      return { remove: async () => {} };
    },
    loadAudio: async (options) => {
      nativeLoads.push(options);
    },
    setPlaybackQueue: async (options) => {
      nativePlans.push(options);
      return { handled: true };
    },
    controlAudio: async () => ({ handled: true }),
    storeAudioChunk: async () => ({ url: 'file:///test.audio' }),
  };
  const audio = new FixtureAudio(),
    bridgeCalls = [],
    toasts = [],
    history = [],
    background = [];
  const audioPool = [audio];
  let createdAudio = 0;
  const normalization = new TrackVolumeNormalization({ getItem: () => 'true', setItem: noop });
  const props = {
    initialPlayback,
    queue,
    queueIndex: initialPlayback?.queueIndex ?? 0,
    queueRef: ref(queue),
    queueIndexRef: ref(initialPlayback?.queueIndex ?? 0),
    setQueue(value) {
      props.queueRef.current = typeof value === 'function' ? value(props.queueRef.current) : value;
    },
    setQueueIndex(value) {
      props.queueIndexRef.current = value;
    },
    repeatModeRef: ref('none'),
    isShuffleRef: ref(shuffled),
    shuffleCycleRef: ref(new shuffle.ShuffleCycle()),
    isWaveActive: false,
    setIsWaveActive: noop,
    isWaveActiveRef: ref(false),
    isWaveStartingRef: ref(false),
    stopWave: noop,
    waveMoodRef: ref('flow'),
    fetchMoreWaveTracks: async () => {},
    recordWavePlayback: noop,
    observeWavePlayback: noop,
    volumeRef: ref(0.8),
    isMutedRef: ref(false),
    crossfadeDurationRef: ref(0),
    isCrossfadingRef: ref(false),
    isScrobblingRef: ref(false),
    fadeIn: noop,
    fadeOut: noop,
    cancelFade: noop,
    shouldStopOnTrackEnd: () => false,
    sleepTimerModeRef: ref('off'),
    stopSnippetRef: ref(noop),
    isSnippetPlayingRef: ref(false),
    audioRef: ref(null),
    playTrackRef: ref(null),
  };
  const bindings = {
    './waveQuality.ts': {
      logWaveQuality: (event) => qualityEvents.push(event),
      WaveQualityEpisode: class extends WaveQualityEpisode {
        constructor(track, id, emit) {
          super(track, id, emit);
        }
      },
    },
    '../types/musicDomain.ts': {
      source: new URL('../../src/shared/types/musicDomain.ts', import.meta.url),
    },
    '../utils/playbackIntent.ts': playbackIntent,
    '../utils/playbackDiagnostics.ts': {
      source: new URL('../../src/shared/utils/playbackDiagnostics.ts', import.meta.url),
    },
    '../utils/playbackQueueOrder': queueOrder,
    '../utils/tastePolicy': tastePolicy,
    '../utils/boundedCache': { BoundedMap, BoundedSet },
    './shuffleCycle.ts': shuffle,
    './queueEntry.ts': queueEntries,
    '../utils/queueEntry': queueEntries,
    '../utils/queueEntry.ts': queueEntries,
    '../utils/audioProgressWatchdog': { AudioProgressWatchdog },
    '../services/playerStreamResolution': {
      source: new URL('../../src/shared/services/playerStreamResolution.ts', import.meta.url),
    },
    '../utils/playerQueueSelection': {
      source: new URL('../../src/shared/utils/playerQueueSelection.ts', import.meta.url),
    },
    '../services/playerCachedSource': {
      source: new URL('../../src/shared/services/playerCachedSource.ts', import.meta.url),
    },
    './playbackTaskScope': {
      source: new URL('../../src/shared/services/playbackTaskScope.ts', import.meta.url),
    },
    './useYouTubeAvailability': { useYouTubeAvailability: () => false },
    '../services/youtubeAvailability': availability ?? {
      isYouTubePlaybackDisabled: () => false,
      subscribeYouTubeAvailability: () => noop,
      isYouTubeItemDisabled: () => false,
      availableQueueIndex,
    },
    '../utils/cachedAudioFailure': { isCachedAudioDecodeError: () => false },
    '../utils/streamResolveError': networkFailures,
    '../utils/streamResolveDeadline': realDeadline
      ? { source: new URL('../../src/shared/utils/streamResolveDeadline.ts', import.meta.url) }
      : { StreamResolveTimeoutError, withStreamResolveDeadline: (promise) => promise },
    'hls.js': {
      __esModule: true,
      default: class {
        static isSupported() {
          return false;
        }
      },
    },
    '../utils/hlsRecovery': { HlsRecoveryBudget },
    '../utils/audioStartup': {
      source: new URL('../../src/shared/utils/audioStartup.ts', import.meta.url),
    },
    '../services/audioCrossfade': {
      AudioCrossfade: realCrossfade
        ? AudioCrossfade
        : class {
            stop() {}
            owns() {
              return false;
            }
            start() {
              return false;
            }
          },
    },
    '../services/trackVolumeNormalization': {
      trackVolumeNormalization: () =>
        realCrossfade ? normalization : { prepare: noop, release: noop },
    },
    '../services/createPlayerAudio': {
      preparePlayerAudio: (target, track) => {
        if (realCrossfade) normalization.prepare(target, track);
      },
      releasePlayerAudio: (target) => {
        if (realCrossfade) normalization.release(target);
      },
      createPlayerAudio: () => {
        if (!realCrossfade) {
          const current = createdAudio++ === 0 ? audio : new FixtureAudio();
          if (!audioPool.includes(current)) audioPool.push(current);
          return current;
        }
        const current = createdAudio++ === 0 ? audio : new FixtureAudio();
        if (!audioPool.includes(current)) audioPool.push(current);
        current.playResult = () => {
          current.paused = false;
          current.readyState = 4;
          current.dispatchEvent(new Event('play'));
          current.startEventVolume = current.volume;
          current.dispatchEvent(new Event('playing'));
          return Promise.resolve();
        };
        return current;
      },
    },
    '../utils/formatters.ts': {
      detectTrackSource: (t) =>
        t.source || (String(t.id).startsWith('yt_') ? 'youtube' : 'soundcloud'),
    },
    '../utils/formatters': {
      detectTrackSource: (t) => t.source,
      resolveTrackCover: () => '',
      toDesktopMediaUrl: (url) => url,
    },
    '../utils/youtubeAccessHint': { emitYouTubeAccessIssue: () => false },
    '../utils/youtubeAudioAccessError': access,
    '../bridge/platformBridge': {
      platformBridge: {
        getNativePlaybackClient: () => 'A'.repeat(32),
        recordPlaybackSession: async (data) => {
          statistics.push(data);
        },
        getFullStreamUrl(t, options, signal) {
          bridgeCalls.push(t.id);
          // Observe the actual silent player lookup, separately from cache downloads.
          if (options?.prefetch) background.push(['prefetch', t.id]);
          return resolve(t, options, signal);
        },
        addListeningHistory: async (data) => {
          history.push(data);
        },
      },
    },
    '../services/audioCacheService': {
      AudioCacheService,
      audioCacheService: cacheService || {
        clear: noop,
        setPlaybackActive: noop,
        getCachedBlobUrl: () => null,
        setPinnedUrl: noop,
        ownsUrl: () => false,
        retainUrl: () => noop,
        prefetchTrack: (t) => background.push(['prefetch', t.id]),
        setPlaybackBuffering: (b) => background.push(['buffering', b]),
        getOrFetchBlobUrl: async (id) => {
          background.push(['blob', id]);
          return null;
        },
      },
    },
    '../services/offlineCacheService': {
      offlineCacheService: {
        getCachedTrackUrl: async () => null,
        ownsUrl: () => false,
        ...offline,
      },
    },
    '../context/ToastContext': { emitToast: (message) => toasts.push(message) },
    '../utils/logger': { logger: { debug: noop, warn: noop } },
    '../services/playbackLogger': { PlaybackLogger: { info: noop, warn: noop, error: noop } },
    '../utils/audioUrlValidator': urls,
    '../utils/crossfade': fade,
    '../utils/playbackRecovery': recovery,
    '../context/audioTypes': { DEFAULT_TRACK_DURATION: 180, STREAM_URL_MAX_AGE_MS: 300000 },
    '../utils/audioVolume': volume,
    '../utils/audioBuffer': buffering,
    '../utils/listeningTime': listening,
    '../utils/shuffleCycle': shuffle,
  };
  Object.defineProperty(bindings, '../utils/streamResolveDeadline.ts', {
    get: () => bindings['../utils/streamResolveDeadline'],
    set: (value) => {
      bindings['../utils/streamResolveDeadline'] = value;
    },
  });
  const connectivity = { onLine: true },
    window = new EventTarget();
  const h = playbackEngineRuntime(
    new URL('../../src/shared/services/playbackEngine.ts', import.meta.url),
    bindings,
    { window, navigator: connectivity, performance: { now }, AbortSignal },
  );
  h.render(props);
  return {
    h,
    audio,
    audioPool,
    props,
    window,
    connectivity,
    background,
    toasts,
    bridgeCalls,
    bindings,
    history,
    nativeLoads,
    nativePlans,
    statistics,
    qualityEvents,
    nativeEmit(event, state = {}) {
      nativeListener({
        audioId: audio.audioId,
        version: nativeLoads.at(-1)?.version ?? 1,
        event,
        position: 0,
        duration: 120,
        buffered: 50,
        playing: event === 'playing',
        prepared: true,
        ...state,
      });
    },
  };
}
