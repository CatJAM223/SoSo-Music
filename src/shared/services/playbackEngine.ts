import type { PlaybackEngineDependencies, ValueRef } from './playbackBindings.ts';
import { createListeningTracker } from './listeningTracker.ts';
import { PreparedAudio } from './preparedAudio.ts';
import { invalidatePlaybackIntent, takePlaybackIntentStart } from '../utils/playbackIntent.ts';
import { PlaybackDiagnostics } from '../utils/playbackDiagnostics.ts';
import type { PlaybackOrigin } from '../types/tastePolicy';
import { normalizePlaybackOrigin, withPlaybackOrigin } from '../utils/tastePolicy';
import type { StreamResolveFailure } from '../utils/streamResolveError';
import {
  isYouTubeItemDisabled,
  isYouTubePlaybackDisabled,
  subscribeYouTubeAvailability,
} from '../services/youtubeAvailability';
import { createStallRecovery } from './stallRecovery.ts';
import {
  createPlayerAudio,
  preparePlayerAudio,
  releasePlayerAudio,
} from '../services/createPlayerAudio';
import type { Track, WaveMood } from '../types/index.ts';
import { detectTrackSource } from '../utils/formatters';
import { emitYouTubeAccessIssue } from '../utils/youtubeAccessHint';
import { platformBridge } from '../bridge/platformBridge';
import { audioCacheService } from '../services/audioCacheService';
import { offlineCacheService } from '../services/offlineCacheService';
import { emitToast } from '../context/ToastContext';
import { logger } from '../utils/logger';
import { PlaybackLogger } from '../services/playbackLogger';
import { personalWave } from './wavePersonal';
import { createPlaybackTransport } from './playbackTransport.ts';
import { cancelAudioStartupFade } from '../utils/audioVolume';
import { readAudioBufferedRanges } from '../utils/audioBuffer';
import { createPlaybackTaskScope } from './playbackTaskScope';
import {
  createPlaybackState,
  type PlaybackSnapshot,
  type TrackChangeDirection,
} from './playbackState.ts';
import { createPlaybackQueue } from './playbackQueue.ts';
import { createTrackTransitions } from './trackTransitions.ts';
import { createMediaRecovery } from './mediaRecovery.ts';
import { createPlaybackRecovery } from './playbackRecoveryController.ts';
import { createPlaybackSourceLoader, getSafeAudioSourceLabel } from './playbackSourceLoader.ts';
import { createPlaybackSources, isPlayableStreamForTrack } from './playbackSources.ts';
import { createPlaybackAudioEvents } from './playbackAudioEvents.ts';
export type {
  PlaybackSnapshot,
  PlaybackPhase,
  StateAction,
  StateWriter,
  TrackChangeDirection,
} from './playbackState.ts';
export type { PlaybackEngineDependencies, ValueRef } from './playbackBindings.ts';
function valueRef<T>(current: T): ValueRef<T> {
  return { current };
}

function createPlaybackRuntime(
  engine: PlaybackEngine,
  state: ReturnType<typeof createPlaybackState>,
) {
  const { currentTrackRef, isPlayingRef } = state;
  const tasks = createPlaybackTaskScope();
  engine.onMount(() => () => tasks.invalidate());
  const diagnostics = new PlaybackDiagnostics((meta) =>
    PlaybackLogger.info('[Playback:Quality]', meta),
  );
  engine.onMount(() => () => diagnostics.cancel('teardown'));
  const preparedAudio = new PreparedAudio();
  engine.onMount(() => () => preparedAudio.clear());
  const {
    setAudioElement,
    setPlaybackIssue,
    setIsPlaying,
    setIsLoadingTrack,
    setCurrentTime,
    setDuration,
    setBufferedRanges,
  } = state;
  const isTransitioningTrackRef = valueRef<boolean>(false);

  function fail(failedLoad?: true, position?: number, failure?: StreamResolveFailure) {
    const audio = engine.dependencies.audioRef.current;
    if (audio) mediaRecovery.handle(audio, failedLoad, position, failure);
  }
  const media = createPlaybackSourceLoader({
    bindings: () => engine.dependencies,
    state,
    tasks,
    isTransitioningTrackRef,
    fadeIn: (audio, seconds) => transitions.fadeIn(audio, seconds),
    fail,
  });
  const { mainHlsRef, armTrackStartupFade, loadStreamIntoAudio, playFallback } = media;
  const getPlaybackPosition = () =>
    media.pendingPosition ??
    (engine.dependencies.audioRef.current?.getAttribute('src')
      ? engine.dependencies.audioRef.current.currentTime
      : media.lastPosition);
  const stallRecovery = createStallRecovery(
    () => ({ requestId: tasks.requestId, track: currentTrackRef.current }),
    (position) => fail(true, position, 'timeout'),
  );
  const clearStalledRecoveryTimer = stallRecovery.cancel;
  let returnedTo: Track | undefined;
  engine.onStateChange('currentTrack', () => {
    const { currentTrack } = engine.getSnapshot();
    if (returnedTo && returnedTo.id !== currentTrack?.id) returnedTo = undefined;
    queue.resetLookahead();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('soso:active-track', { detail: currentTrack }));
    }
  });
  const listening = createListeningTracker({
    enabled: () => engine.dependencies.isScrobblingRef.current,
    playbackFailed: () => mediaRecovery.failed(tasks.requestId),
    waveMood: () =>
      engine.dependencies.isWaveActiveRef.current
        ? engine.dependencies.waveMoodRef.current
        : undefined,
    observeWavePlayback: (track, seconds) =>
      engine.dependencies.observeWavePlayback(track, seconds),
    observeWaveQuality: (track, event) => engine.dependencies.observeWaveQuality?.(track, event),
    recordWavePlayback: (...args) => {
      const [track, seconds, duration] = args;
      const active = engine.dependencies.isWaveActiveRef.current;
      const returning = returnedTo && track.id === returnedTo.id;
      if (returning) returnedTo = undefined;
      if (engine.dependencies.isWaveStartingRef.current) return;
      const reaction = active ? engine.dependencies.recordWavePlayback(...args) : undefined;
      // The tracker only calls this path for plays without playback errors.
      if (
        duration > 0 &&
        seconds >= 0.85 * duration &&
        engine.dependencies.isScrobblingRef.current &&
        !engine.dependencies.roomFollowerRef?.current &&
        (returning || !active)
      )
        engine.dependencies.personalListen?.(track, returning ? 'return' : 'listen');
      return reaction;
    },
    persist: (checkpoint) => platformBridge.recordPlaybackSession(checkpoint),
  });
  const { startPlaybackSession, samplePlayback, savePlaybackSession, finishPlaybackSession } =
    listening;

  const queue = createPlaybackQueue({
    bindings: () => engine.dependencies,
    current: () => currentTrackRef.current,
    request: () => tasks.requestId,
    intent: () => tasks.intent,
    prepared: preparedAudio,
    prefetch: (track) => sources.prefetchTrackStream(track),
  });
  const transitions = createTrackTransitions({
    bindings: () => engine.dependencies,
    loadId: () => tasks.loadId,
    hls: mainHlsRef,
    pendingStarts: media.pendingStarts,
    setAudioElement,
    armFade: (audio) => armTrackStartupFade(audio),
    started() {
      setIsPlaying(true);
      setIsLoadingTrack(false);
    },
    failed: fail,
  });
  function stopFailedAudio() {
    const audio = engine.dependencies.audioRef.current;
    if (audio) finishPlaybackSession(audio);
    isTransitioningTrackRef.current = false;
    tasks.needsResolve = true;
    tasks.pending = false;
    setIsPlaying(false);
    setIsLoadingTrack(false);
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
  }

  const recovery = createPlaybackRecovery({
    read: () => ({
      requestId: tasks.requestId,
      intent: tasks.intent,
      track: currentTrackRef.current,
      snippet: engine.dependencies.isSnippetPlayingRef.current,
      prepareOnly: tasks.prepareOnly,
      audio: engine.dependencies.audioRef.current,
    }),
    suspend(kind, track, position) {
      engine.dependencies.cancelFade();
      transitions.stop();
      const audio = engine.dependencies.audioRef.current;
      const resumeAt = Math.max(0, position ?? getPlaybackPosition());
      if (audio) {
        samplePlayback(audio, true);
        savePlaybackSession(true);
      }
      state.transition('waiting-network');
      diagnostics.failed(kind);
      sources.reject(track);
      tasks.invalidate();
      const requestId = tasks.requestId;
      mediaRecovery.remember(requestId, audio?.src || '', 2);
      media.pendingPosition = resumeAt;
      media.lastPosition = resumeAt;
      tasks.pending = false;
      tasks.needsResolve = true;
      isTransitioningTrackRef.current = false;
      clearStalledRecoveryTimer();
      mainHlsRef.current?.destroy();
      mainHlsRef.current = null;
      if (audio) {
        media.pendingSeeks.get(audio)?.();
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
      setIsPlaying(false);
      setIsLoadingTrack(false);
      setCurrentTime(resumeAt);
      audioCacheService.setPlaybackBuffering(true);
      return resumeAt;
    },
    issue: (kind, autoResume) => setPlaybackIssue({ kind, autoResume }),
    retry: (track, position, prepareOnly) =>
      void playTrack(
        track,
        undefined,
        engine.dependencies.isWaveActiveRef.current,
        position,
        undefined,
        {
          prepareOnly,
          retry: 'automatic',
        },
      ),
    isPlayable: isPlayableStreamForTrack,
    preview: (track, failed) => playFallback(track, track.preview, 0, failed),
    canAdvance: queue.canSkipUnavailable,
    stop(reason) {
      const current = currentTrackRef.current;
      if (
        current &&
        engine.dependencies.isWaveActiveRef.current &&
        current.queueEntryRole === 'wave'
      )
        personalWave.markUnavailable(current);
      state.transition('failed');
      diagnostics.failed(reason);
      stopFailedAudio();
    },
    notify: emitToast,
    schedule: tasks.scheduleRecovery,
    next: () => nextTrack(),
  });
  engine.onMount(recovery.mount);

  const sources = createPlaybackSources({
    audio: () => engine.dependencies.audioRef.current,
    state,
    tasks,
    media,
    diagnostics,
    recovery,
    isTransitioningTrackRef,
  });
  engine.onMount(sources.mount);
  const mediaRecovery = createMediaRecovery({
    read: () => ({
      audio: engine.dependencies.audioRef.current,
      track: currentTrackRef.current,
      requestId: tasks.requestId,
      pending: tasks.pending,
      position: media.pendingPosition,
      signal: tasks.signal,
    }),
    clearStall: clearStalledRecoveryTimer,
    isCached: (track, url) =>
      audioCacheService.getCachedBlobUrl(track.id) === url || offlineCacheService.ownsUrl(url),
    discardDamaged(track, url) {
      audioCacheService.discardByUrl(url);
      if (offlineCacheService.ownsUrl(url)) {
        void offlineCacheService
          .removeCachedTrack(track.id, detectTrackSource(track))
          .catch(() => {});
      }
    },
    reject: sources.reject,
    describe: getSafeAudioSourceLabel,
    warn: (message, duration) => emitToast(message, 'warning', duration),
    resolve: (track, options, signal) => platformBridge.getFullStreamUrl(track, options, signal),
    isPlayable: isPlayableStreamForTrack,
    setLoading: setIsLoadingTrack,
    setResolving(pending) {
      if (pending) {
        state.transition('recovering');
        diagnostics.recovering();
      }
      tasks.pending = pending;
    },
    load(track, url, position) {
      sources.remember(track, url);
      if (engine.dependencies.audioRef.current)
        loadStreamIntoAudio(
          engine.dependencies.audioRef.current,
          mainHlsRef,
          url,
          position,
          false,
          track.id,
          true,
        );
    },
    preview: playFallback,
    wait: recovery.wait,
    unavailable: recovery.unavailable,
    stopForAccess(reason, track) {
      state.transition('failed');
      diagnostics.failed(reason);
      stopFailedAudio();
      return emitYouTubeAccessIssue({ reason, source: 'track', trackId: track.id });
    },
  });
  const refreshWaveContinuation = (adoptMood?: WaveMood) => {
    listening.adoptMood(adoptMood);
    if (engine.isMounted) queue.prefetchUpcoming();
  };
  // Initialize main audio element once
  engine.onMount(() => {
    const audio = createPlayerAudio();
    audio.preload = 'auto';
    audio.autoplay = false;
    engine.dependencies.audioRef.current = audio;
    setAudioElement(audio);
    return () => {
      media.lastPosition = getPlaybackPosition();
      media.dispose();
      audioCacheService.clear();
      engine.dependencies.audioRef.current?.pause();
      if (engine.dependencies.audioRef.current) {
        cancelAudioStartupFade(engine.dependencies.audioRef.current);
        releasePlayerAudio(engine.dependencies.audioRef.current);
      }
      transitions.stop();
    };
  });

  const events = createPlaybackAudioEvents({
    engine,
    state,
    tasks,
    media,
    listening,
    queue,
    transitions,
    recovery,
    mediaRecovery,
    stallRecovery,
    diagnostics,
    preparedAudio,
    isTransitioningTrackRef,
    next: () => nextTrack(),
    accepted: (id) => sources.rejected.delete(id),
  });
  engine.onStateChange('audioElement', events.attach);
  // Play full track with automatic queue management
  const playTrack = async (
    track: Track,
    newQueue?: Track[],
    fromWave = false,
    resumePosition?: number,
    origin?: PlaybackOrigin,
    options: {
      prepareOnly?: boolean;
      preparedMixEntry?: ReturnType<PreparedAudio['take']>;
      direction?: TrackChangeDirection;
      retry?: 'manual' | 'automatic';
    } = {},
  ) => {
    if (!engine.isMounted) return;
    const { prepareOnly = false, preparedMixEntry, direction } = options;
    const commandStartedAt = performance.now();
    const selectionStartedAt = takePlaybackIntentStart(track) ?? commandStartedAt;
    if (newQueue) {
      const context =
        normalizePlaybackOrigin(origin) ||
        (fromWave ? { kind: 'wave' as const } : { kind: 'manual' as const });
      newQueue = newQueue.map((item) =>
        fromWave && item.queueEntryRole === 'manual' && item.queueOrigin
          ? item
          : withPlaybackOrigin(item, context),
      );
      track = withPlaybackOrigin(track, context);
    } else if (origin) track = withPlaybackOrigin(track, origin);
    invalidatePlaybackIntent();
    const startPosition =
      typeof resumePosition === 'number' && Number.isFinite(resumePosition)
        ? Math.max(0, Math.min(resumePosition, track.duration || Infinity))
        : 0;
    if (isYouTubeItemDisabled(track)) {
      const available = newQueue?.find((candidate) => !isYouTubeItemDisabled(candidate));
      if (!available) return;
      track = available;
    }
    const temporaryRetry = !!options.retry;
    const attempt = recovery.begin(options.retry === 'automatic');
    setPlaybackIssue(null);
    const clickStartTime = Date.now();
    events.begin(clickStartTime);
    const artistName =
      track.artist?.name ||
      (typeof track.artist === 'string' ? track.artist : '') ||
      'Unknown Artist';
    PlaybackLogger.info(
      `[Track:Click] "${track.title}" by "${artistName}" (id: ${track.id}, source: ${track.source || 'auto'}, wave: ${Boolean(fromWave)})`,
    );
    // If a snippet is currently playing, immediately stop it
    engine.dependencies.stopSnippetRef.current?.();
    engine.dependencies.cancelFade();
    engine.dependencies.isCrossfadingRef.current = false;
    queue.setSource(track, newQueue, fromWave);
    let audio = engine.dependencies.audioRef.current;
    if (!audio) return;
    const prepared =
      preparedMixEntry ??
      (!prepareOnly && !startPosition && !temporaryRetry && !sources.rejected.has(String(track.id))
        ? preparedAudio.take(track, true)
        : undefined);
    if (!prepared && preparedAudio.wasRejected(track)) sources.rejected.add(String(track.id));
    if (!prepared || preparedMixEntry) preparedAudio.clear();
    cancelAudioStartupFade(audio);
    tasks.prepareOnly = prepareOnly;
    if (!temporaryRetry) finishPlaybackSession(audio);
    const incoming = transitions.begin(audio);
    audio = incoming.audio;
    clearStalledRecoveryTimer();
    media.resetBuffer();
    // Mark track transition in progress to prevent intermediate pause events from desyncing state
    isTransitioningTrackRef.current = true;
    const currentRequestId = tasks.begin(temporaryRetry, clickStartTime);
    diagnostics.begin(
      currentRequestId,
      track.id,
      detectTrackSource(track),
      selectionStartedAt,
      temporaryRetry,
      commandStartedAt - selectionStartedAt,
    );
    PlaybackLogger.info('[Track:Request] Playback request allocated', {
      requestId: currentRequestId,
      trackId: track.id,
      source: track.source,
      reason: temporaryRetry ? 'automatic-retry' : 'selection',
      attempt,
    });
    media.pendingSeeks.get(audio)?.();
    sources.prioritize(track);
    audio = transitions.attach(audio, prepared);
    track = queue.select(track, newQueue, typeof resumePosition === 'number');
    track.source = detectTrackSource(track);
    preparePlayerAudio(audio, track);
    media.pendingPosition = startPosition;
    media.lastPosition = startPosition;
    if (!temporaryRetry) startPlaybackSession(track, startPosition);
    state.beginTrack(track, startPosition, direction);
    mediaRecovery.reset();
    if (prepared) {
      diagnostics.sourceReady('prepared');
      tasks.pending = false;
      media.bufferedSource = { audio, url: audio.currentSrc || audio.src };
      setBufferedRanges(readAudioBufferedRanges(audio, media.bufferedSource));
      if (Number.isFinite(audio.duration) && audio.duration > 0) setDuration(audio.duration);
      sources.remember(track, prepared.url);
      await transitions.startPrepared(prepared, incoming.overlap, tasks.signal);
      return;
    }

    return sources.load(audio, track, startPosition, clickStartTime);
  };
  engine.onMount(() => {
    engine.dependencies.playTrackRef.current = playTrack;
  });
  engine.onMount(() => {
    const changed = () => {
      if (!isYouTubePlaybackDisabled()) return;
      transitions.stop();
      if (!isYouTubeItemDisabled(currentTrackRef.current)) return;
      diagnostics.cancel('source-disabled');
      tasks.invalidate();
      isTransitioningTrackRef.current = false;
      engine.dependencies.cancelFade();
      const audio = engine.dependencies.audioRef.current;
      if (audio) {
        finishPlaybackSession(audio);
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
      setIsLoadingTrack(false);
      setIsPlaying(false);
      engine.dependencies.stopWave();
    };
    const unsubscribe = subscribeYouTubeAvailability(changed);
    changed();
    return unsubscribe;
  });
  const { pauseMainAudio, resumeMainAudio, togglePlay, seek } = createPlaybackTransport({
    bindings: () => engine.dependencies,
    state,
    tasks,
    media,
    diagnostics,
    listening,
    isTransitioningTrackRef,
    events,
    getPlaybackPosition,
    stopTransition: transitions.stop,
    cancelPending() {
      preparedAudio.clearIfLoading();
      clearStalledRecoveryTimer();
      recovery.cancel();
    },
    play: (track, position, retry) =>
      void playTrack(
        track,
        undefined,
        false,
        position,
        undefined,
        retry ? { retry: 'manual' } : undefined,
      ),
  });
  const stopQueuePlayback = () => {
    const audio = engine.dependencies.audioRef.current;
    if (audio) finishPlaybackSession(audio);
    tasks.needsResolve = true;
    tasks.invalidate();
    pauseMainAudio();
    state.transition('ended');
  };
  // playTrack selects metadata/queue synchronously before its first async cache
  // lookup. Cancel that request immediately so staging never starts audio.
  const selectPausedTrack = (track: Track, queue: Track[], position: number) => {
    void playTrack(track, queue, false, position);
    pauseMainAudio();
  };
  const preparePlayback = (track: Track, queue: Track[], position: number) =>
    void playTrack(track, queue, false, position, undefined, { prepareOnly: true });
  const prepareWaveMix = async (track: Track, signal: AbortSignal) => {
    if (!engine.isMounted || !engine.dependencies.audioRef.current || isYouTubeItemDisabled(track))
      return null;
    const preparedMix = new PreparedAudio();
    const ready = await preparedMix.prepareReady(track, signal, sources.resolveMix);
    if (!ready || signal.aborted) {
      preparedMix.clear();
      return null;
    }
    const cancel = () => preparedMix.clear();
    signal.addEventListener('abort', cancel, { once: true });
    return (queue: Track[], activate: () => void) => {
      if (signal.aborted || !engine.isMounted || isYouTubeItemDisabled(track)) return false;
      signal.removeEventListener('abort', cancel);
      const entry = preparedMix.take(track);
      if (!entry) return false;
      activate();
      void playTrack(queue[0], queue, true, undefined, undefined, { preparedMixEntry: entry });
      return true;
    };
  };
  const isPlaybackReady = () =>
    !!engine.dependencies.audioRef.current?.getAttribute('src') &&
    !tasks.pending &&
    engine.dependencies.audioRef.current.readyState >= 3 &&
    !engine.dependencies.audioRef.current.seeking;
  // Next track, including infinite wave queue handling
  const nextTrack = async (reason?: 'dislike') => {
    invalidatePlaybackIntent();
    const audio = engine.dependencies.audioRef.current;
    const reachedEnd = !!audio?.ended || transitions.automatic;
    const direction = reachedEnd ? undefined : 'next';
    if (audio) finishPlaybackSession(audio, reachedEnd, reason === 'dislike' ? 'dislike' : 'skip');
    await queue.next({
      play: (track, wave) =>
        void playTrack(track, undefined, wave, undefined, undefined, { direction }),
      stop: stopQueuePlayback,
      loading: () => setIsLoadingTrack(true),
      unavailable() {
        setIsLoadingTrack(false);
        setIsPlaying(false);
        emitToast('Не удалось загрузить новые треки для волны', 'warning', 3500);
      },
    });
  };
  // Previous Track
  const prevTrack = () => {
    invalidatePlaybackIntent();
    const audio = engine.dependencies.audioRef.current;
    if (audio && audio.currentTime > 3 && !isYouTubeItemDisabled(currentTrackRef.current)) {
      finishPlaybackSession(audio);
      if (currentTrackRef.current) startPlaybackSession(currentTrackRef.current);
      audio.currentTime = 0;
      setCurrentTime(0);
      return;
    }
    const prevTrk = queue.previous();
    if (prevTrk) {
      returnedTo = prevTrk;
      playTrack(prevTrk, undefined, false, undefined, undefined, { direction: 'previous' });
    }
  };
  return {
    getPlaybackPosition,
    currentTrackRef,
    isPlayingRef,
    streamRequestIdRef: tasks.requestIdRef,
    resolvedStreamCache: sources.cache,
    isTransitioningTrackRef,
    loadStreamIntoAudio,
    playTrack,
    togglePlay,
    seek,
    nextTrack,
    prevTrack,
    pauseMainAudio,
    selectPausedTrack,
    preparePlayback,
    prepareWaveMix,
    refreshWaveContinuation,
    isPlaybackReady,
    resumeMainAudio,
  };
}
type Cleanup = void | (() => void);
type StateKey = keyof PlaybackSnapshot;

/** Owns media, cancellation, recovery and observable snapshots without a React runtime. */
export class PlaybackEngine {
  dependencies: PlaybackEngineDependencies;
  private controls: ReturnType<typeof createPlaybackRuntime>;
  private readonly state: ReturnType<typeof createPlaybackState>;
  private mounts: Array<() => Cleanup> = [];
  private mountCleanups: Array<() => void> = [];
  private effects = new Map<string, () => Cleanup>();
  private effectCleanups = new Map<string, () => void>();
  private listeners = new Set<() => void>();
  private notificationQueued = false;
  presentationVisible = true;
  refreshBuffer?: () => void;
  setPresentationVisible(visible: boolean) {
    if (this.presentationVisible === visible) return;
    this.presentationVisible = visible;
    if (visible && this.isMounted) {
      this.refreshBuffer?.();
      this.notify();
    }
  }
  isMounted = false;
  constructor(dependencies: PlaybackEngineDependencies) {
    this.dependencies = dependencies;
    this.state = createPlaybackState(
      dependencies.initialPlayback,
      () => this.isMounted,
      (key) => this.stateChanged(key),
    );
    this.controls = createPlaybackRuntime(this, this.state);
  }
  setDependencies(next: PlaybackEngineDependencies): void {
    this.dependencies = next;
  }
  onMount(callback: () => Cleanup): void {
    this.mounts.push(callback);
  }
  onStateChange(key: StateKey, callback: () => Cleanup): void {
    this.effects.set(key, callback);
  }
  private runEffect(key: string): void {
    this.effectCleanups.get(key)?.();
    this.effectCleanups.delete(key);
    const cleanup = this.effects.get(key)?.();
    if (typeof cleanup === 'function') this.effectCleanups.set(key, cleanup);
  }
  stateChanged(key: StateKey): void {
    if (this.isMounted) this.runEffect(key);
    // Keep the live position readable for persistence, the widget and room sync.
    // Only the visual progress notification can wait for the window to return.
    if (!this.presentationVisible && (key === 'currentTime' || key === 'bufferedRanges')) return;
    this.notify();
  }
  private notify(): void {
    if (!this.isMounted || this.notificationQueued) return;
    this.notificationQueued = true;
    void Promise.resolve().then(() => {
      this.notificationQueued = false;
      if (this.isMounted) for (const listener of this.listeners) listener();
    });
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = (): PlaybackSnapshot => {
    return this.state.getSnapshot();
  };
  getControls(): ReturnType<typeof createPlaybackRuntime> {
    return this.controls;
  }
  mount(): void {
    if (this.isMounted) return;
    this.isMounted = true;
    try {
      for (const key of this.effects.keys()) this.runEffect(key);
      for (const mount of this.mounts) {
        const cleanup = mount();
        if (typeof cleanup === 'function') this.mountCleanups.push(cleanup);
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }
  dispose(): void {
    if (!this.isMounted) return;
    this.controls.pauseMainAudio();
    this.isMounted = false;
    const cleanups = [...this.effectCleanups.values(), ...this.mountCleanups.reverse()];
    this.effectCleanups.clear();
    this.mountCleanups = [];
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch (error) {
        logger.warn('[PlaybackEngine] Cleanup failed', error);
      }
    }
  }
}
