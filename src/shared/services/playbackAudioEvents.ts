import { completeStartupBudget } from '../utils/playbackStartupBudget';
import { AudioProgressWatchdog } from '../utils/audioProgressWatchdog';
import { hasAudioBufferHeadroom, watchAudioBuffer } from '../utils/audioBuffer';
import { applyAudioVolume, hasAudioStartupFade } from '../utils/audioVolume';
import { shouldRecordListeningStart } from '../utils/playbackRecovery';
import { detectTrackSource } from '../utils/formatters';
import { DEFAULT_TRACK_DURATION } from '../context/audioTypes';
import { platformBridge } from '../bridge/platformBridge';
import { emitToast } from '../context/ToastContext';
import { audioCacheService } from './audioCacheService.ts';
import { offlineCacheService } from './offlineCacheService.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import { watchDecoderProgress } from './decoderProgress.ts';
import type { PlaybackEngineDependencies, ValueRef } from './playbackBindings.ts';
import type { PlaybackTasks } from './playbackTaskScope.ts';
import type { PlaybackSourceLoader } from './playbackSourceLoader.ts';
import type { createPlaybackState } from './playbackState.ts';
import type { createListeningTracker } from './listeningTracker.ts';
import type { createPlaybackQueue } from './playbackQueue.ts';
import type { createTrackTransitions } from './trackTransitions.ts';
import type { createMediaRecovery } from './mediaRecovery.ts';
import type { createPlaybackRecovery } from './playbackRecoveryController.ts';
import type { createStallRecovery } from './stallRecovery.ts';
import type { PlaybackDiagnostics } from '../utils/playbackDiagnostics.ts';
import type { PreparedAudio } from './preparedAudio.ts';
import type { StreamResolveFailure } from '../utils/streamResolveError';
interface AudioEventsOwner {
  engine: {
    dependencies: PlaybackEngineDependencies;
    presentationVisible: boolean;
    refreshBuffer?: () => void;
  };
  state: ReturnType<typeof createPlaybackState>;
  tasks: PlaybackTasks;
  media: PlaybackSourceLoader;
  listening: ReturnType<typeof createListeningTracker>;
  queue: ReturnType<typeof createPlaybackQueue>;
  transitions: ReturnType<typeof createTrackTransitions>;
  recovery: Pick<ReturnType<typeof createPlaybackRecovery>, 'playing'>;
  mediaRecovery: Pick<ReturnType<typeof createMediaRecovery>, 'reset' | 'handle'>;
  stallRecovery: ReturnType<typeof createStallRecovery>;
  diagnostics: PlaybackDiagnostics;
  preparedAudio: Pick<PreparedAudio, 'clearIfLoading'>;
  isTransitioningTrackRef: ValueRef<boolean>;
  next: () => void;
  accepted: (id: string) => void;
}
export function createPlaybackAudioEvents(owner: AudioEventsOwner) {
  const {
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
  } = owner;
  const {
    setIsPlaying,
    setIsLoadingTrack,
    setCurrentTime,
    setCurrentTrack,
    setPlaybackIssue,
    setDuration,
  } = state;
  const { startPlaybackSession, samplePlayback, savePlaybackSession, finishPlaybackSession } =
    listening;
  const { mainHlsRef } = media;
  const clearStalledRecoveryTimer = stallRecovery.cancel;
  const watchdog = new AudioProgressWatchdog();
  let bufferingStartedAt = 0;
  let lastLoggedPlaybackRequest: number | null = null;
  const events = {
    startedAt: 0,
    historyRequest: -1,
    begin(time: number) {
      events.startedAt = time;
      bufferingStartedAt = 0;
    },
    resetProgress: () => {},
    attach,
  };
  function attach() {
    const audio = state.getSnapshot().audioElement;
    if (!audio) return;
    applyAudioVolume(
      audio,
      engine.dependencies.volumeRef.current,
      engine.dependencies.isMutedRef.current,
    );
    const decoderWatch = watchDecoderProgress(audio, {
      watchdog,
      isCurrent: () => engine.dependencies.audioRef.current === audio,
      read: () => ({
        requestId: tasks.requestId,
        trackId: state.getSnapshot().currentTrack?.id,
        source: media.bufferedSource,
        playing:
          !tasks.pending && !isTransitioningTrackRef.current && state.getSnapshot().isPlaying,
      }),
      reload: (position) => mediaRecovery.handle(audio, true, position),
      exhausted() {
        diagnostics.failed('decoder-stall');
        samplePlayback(audio, true);
        savePlaybackSession(true);
        tasks.invalidate();
        tasks.needsResolve = true;
        setIsPlaying(false);
        setIsLoadingTrack(false);
        audio.pause();
        emitToast(
          'Воспроизведение зависло. Нажмите «Воспроизвести», чтобы попробовать снова.',
          'warning',
          5000,
        );
      },
    });
    events.resetProgress = decoderWatch.reset;
    const buffer = watchAudioBuffer(audio, {
      active: () => engine.dependencies.audioRef.current === audio,
      visible: () => engine.presentationVisible,
      source: () => media.bufferedSource,
      update: state.setBufferedRanges,
    });
    engine.refreshBuffer = buffer.refresh;
    const handleTimeUpdate = () => {
      if (engine.dependencies.audioRef.current !== audio) return;
      if (audio.currentTime > 0) clearStalledRecoveryTimer();
      if (media.pendingPosition && audio.currentTime + 0.25 < media.pendingPosition) return;
      media.pendingPosition = null;
      media.lastPosition = audio.currentTime;
      setCurrentTime(audio.currentTime);
      // A final timeupdate can arrive with paused=true before pause/ended.
      // Leave the previous position intact for the forced sample in those handlers.
      if (!audio.paused) {
        samplePlayback(audio);
        savePlaybackSession();
      }
      // Resolve the immediate next song as soon as playback is stable; leave bulk work for later.
      if (
        !tasks.pending &&
        !audio.paused &&
        audio.readyState >= 3 &&
        audio.currentTime >= (engine.dependencies.isWaveActiveRef.current ? 1 : 2) &&
        hasAudioBufferHeadroom(audio)
      ) {
        // The audible track is already buffered by the media element. Reserve the single
        // speculative download slot and memory budget for upcoming songs instead.
        queue.prefetchUpcoming(audio.currentTime >= 10);
      }
      if (transitions.nearEnd(audio, queue.hasNext)) owner.next();
    };
    const handleDurationChange = () => {
      if (engine.dependencies.audioRef.current !== audio) return;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        const rounded = Math.round(audio.duration);
        setDuration(rounded);
        const trk = state.getSnapshot().currentTrack;
        if (trk && (!trk.duration || trk.duration === DEFAULT_TRACK_DURATION)) {
          trk.duration = rounded;
          setCurrentTrack((prev) => (prev ? { ...prev, duration: rounded } : null));
          queue.updateDuration(trk, rounded);
        }
      }
    };
    const handleEnded = () => {
      if (engine.dependencies.audioRef.current !== audio) return;
      // The previous source can finish while its replacement is still resolving.
      if (isTransitioningTrackRef.current) return;
      state.transition('ended');
      diagnostics.pause('ended');
      audioCacheService.setPlaybackActive(false);
      const repeatOne =
        !engine.dependencies.isWaveActiveRef.current &&
        engine.dependencies.repeatModeRef.current === 'one';
      finishPlaybackSession(audio, true);
      clearStalledRecoveryTimer();
      engine.dependencies.cancelFade();
      engine.dependencies.isCrossfadingRef.current = false;
      // Sleep timer: End of track mode
      if (engine.dependencies.roomFollowerRef?.current) {
        setIsPlaying(false);
        return;
      }
      if (engine.dependencies.shouldStopOnTrackEnd()) {
        setIsPlaying(false);
        emitToast(
          'Таймер сна: трек завершён, воспроизведение остановлено. Приятных снов! 😴',
          'info',
          5000,
        );
        return;
      }
      if (repeatOne) {
        events.historyRequest = -1;
        const trk = state.getSnapshot().currentTrack;
        if (trk) startPlaybackSession(trk);
        transitions.repeat(audio, tasks.signal);
      } else {
        owner.next();
      }
    };
    const handlePlay = () => {
      if (engine.dependencies.audioRef.current !== audio || tasks.pending) return;
      if (audio.paused) return;
      if (!transitions.active && !isTransitioningTrackRef.current && !hasAudioStartupFade(audio)) {
        engine.dependencies.cancelFade();
        audio.volume = engine.dependencies.isMutedRef.current
          ? 0
          : engine.dependencies.volumeRef.current;
      }
      listening.resetPosition(audio.currentTime);
      const trk = state.getSnapshot().currentTrack;
      const requestId = tasks.requestId;
      if (trk && shouldRecordListeningStart(requestId, events.historyRequest)) {
        events.historyRequest = requestId;
        const artistName =
          typeof trk.artist === 'object' ? trk.artist?.name || '' : String(trk.artist || '');
        const cover =
          trk.album?.cover_medium ||
          trk.album?.cover_xl ||
          trk.album?.cover_big ||
          trk.album?.cover ||
          '';
        platformBridge
          .addListeningHistory({
            track_id: trk.id,
            title: trk.title,
            artist: artistName,
            album: trk.album?.title || '',
            cover_url: cover,
            source: detectTrackSource(trk),
            duration: trk.duration || DEFAULT_TRACK_DURATION,
          })
          .then(() => window.dispatchEvent(new Event('soso:history-updated')))
          .catch(() => {});
      }
    };
    const handlePause = () => {
      if (engine.dependencies.audioRef.current !== audio) return;
      clearStalledRecoveryTimer();
      samplePlayback(audio, true);
      savePlaybackSession(true);
      if (isTransitioningTrackRef.current) return;
      // A pause event queued for the previous source can arrive after the next one starts.
      if (!audio.paused) return;
      audioCacheService.setPlaybackActive(false);
      setIsPlaying(false);
    };
    const handleSeeking = () => {
      if (engine.dependencies.audioRef.current !== audio) return;
      listening.resetPosition(audio.currentTime);
    };
    const handleError = (
      failedLoad?: Event | true,
      position?: number,
      failure?: StreamResolveFailure,
    ) => mediaRecovery.handle(audio, failedLoad, position, failure);

    const handlePlaying = () => {
      if (engine.dependencies.audioRef.current !== audio || tasks.pending) return;
      if (audio.paused) return;
      completeStartupBudget(tasks.signal);
      listening.started();
      const recoveryAttempt = recovery.playing();
      setPlaybackIssue(null);
      audioCacheService.setPlaybackBuffering(false);
      audioCacheService.setPlaybackActive(true);
      clearStalledRecoveryTimer();
      isTransitioningTrackRef.current = false;
      setIsPlaying(true);
      setIsLoadingTrack(false);
      mediaRecovery.reset();
      const trk = state.getSnapshot().currentTrack;
      if (trk) owner.accepted(String(trk.id));
      state.transition('playing');
      const delivery =
        mainHlsRef.current || audio.src.includes('.m3u8')
          ? 'hls'
          : audio.src.startsWith('blob:') ||
              audioCacheService.ownsUrl(audio.src) ||
              offlineCacheService.ownsUrl(audio.src)
            ? 'local-cache'
            : 'progressive';
      diagnostics.playing(delivery);
      const requestId = tasks.requestId;
      const bufferingMs = bufferingStartedAt ? Math.max(0, Date.now() - bufferingStartedAt) : 0;
      bufferingStartedAt = 0;
      // 'playing' also fires on seek/resume/buffer recovery; it is not a new track start.
      if (lastLoggedPlaybackRequest === requestId) {
        PlaybackLogger.info('[AudioPlayer:Resumed] Playback continued', {
          event: 'playback-resume',
          trackId: trk?.id,
          requestId,
          bufferingMs,
        });
        return;
      }
      lastLoggedPlaybackRequest = requestId;
      const latencyStr = events.startedAt ? ` (${Date.now() - events.startedAt}ms from click)` : '';
      PlaybackLogger.info(
        `[AudioPlayer:Playing] "${trk?.title || 'Unknown'}" started playback${latencyStr} [duration: ${Math.round(audio.duration || 0)}s]`,
        {
          event: 'playback-start',
          requestId,
          elapsedMs: Math.max(0, Date.now() - events.startedAt),
          attempt: recoveryAttempt,
          trackId: trk?.id,
          source: trk ? detectTrackSource(trk) : 'unknown',
          delivery,
        },
      );
    };
    const handleWaiting = () => {
      if (engine.dependencies.audioRef.current !== audio || tasks.pending) return;
      preparedAudio.clearIfLoading();
      state.transition('buffering');
      diagnostics.waiting();
      audioCacheService.setPlaybackBuffering(true);
      queue.resetLookahead();
      const trk = state.getSnapshot().currentTrack;
      if (!bufferingStartedAt) {
        bufferingStartedAt = Date.now();
        PlaybackLogger.info(
          `[AudioPlayer:Buffering] Buffering audio for "${trk?.title || 'Unknown'}" (readyState: ${audio.readyState})`,
          { requestId: tasks.requestId, trackId: trk?.id },
        );
      }
      stallRecovery.schedule(audio);
    };
    const handleStalled = () => {
      if (engine.dependencies.audioRef.current !== audio) return;
      if (audio.readyState < 3) preparedAudio.clearIfLoading();
      const trk = state.getSnapshot().currentTrack;
      PlaybackLogger.warn(
        `[AudioPlayer:Stalled] Audio stalled for "${trk?.title || 'Unknown'}" (readyState: ${audio.readyState})`,
      );
      stallRecovery.schedule(audio);
    };
    const handleCanPlay = () => {
      if (engine.dependencies.audioRef.current !== audio) return;
      clearStalledRecoveryTimer();
    };

    const handlers: Record<string, EventListener> = {
      timeupdate: handleTimeUpdate,
      loadedmetadata: handleDurationChange,
      durationchange: handleDurationChange,
      ended: handleEnded,
      play: handlePlay,
      playing: handlePlaying,
      waiting: handleWaiting,
      stalled: handleStalled,
      canplay: handleCanPlay,
      pause: handlePause,
      seeking: handleSeeking,
      error: handleError,
    };
    for (const [name, handler] of Object.entries(handlers)) audio.addEventListener(name, handler);
    if (!audio.paused) {
      handlePlay();
      handlePlaying();
    }
    return () => {
      decoderWatch.dispose();

      if (events.resetProgress === decoderWatch.reset) events.resetProgress = () => {};
      buffer.dispose();
      if (engine.refreshBuffer === buffer.refresh) engine.refreshBuffer = undefined;
      if (engine.dependencies.audioRef.current === audio) finishPlaybackSession(audio);
      if (engine.dependencies.audioRef.current === audio && mainHlsRef.current) {
        mainHlsRef.current.destroy();
        mainHlsRef.current = null;
      }

      for (const [name, handler] of Object.entries(handlers))
        audio.removeEventListener(name, handler);
      clearStalledRecoveryTimer();
      if (!transitions.owns(audio)) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
    };
  }
  return events;
}
