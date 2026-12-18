import { invalidatePlaybackIntent } from '../utils/playbackIntent.ts';
import { isYouTubeItemDisabled } from './youtubeAvailability.ts';
import { detectTrackSource } from '../utils/formatters';
import { applyAudioVolume, cancelAudioStartupFade } from '../utils/audioVolume';
import type { Track } from '../types/index.ts';
import type { PlaybackEngineDependencies, ValueRef } from './playbackBindings.ts';
import type { createPlaybackState } from './playbackState.ts';
import type { PlaybackTasks } from './playbackTaskScope.ts';
import type { PlaybackSourceLoader } from './playbackSourceLoader.ts';
import type { createListeningTracker } from './listeningTracker.ts';
import type { PlaybackDiagnostics } from '../utils/playbackDiagnostics.ts';

interface Transport {
  bindings: () => Pick<
    PlaybackEngineDependencies,
    | 'audioRef'
    | 'cancelFade'
    | 'isSnippetPlayingRef'
    | 'stopSnippetRef'
    | 'volumeRef'
    | 'isMutedRef'
    | 'queueRef'
    | 'isWaveStartingRef'
    | 'stopWave'
  >;
  state: ReturnType<typeof createPlaybackState>;
  tasks: PlaybackTasks;
  media: Pick<
    PlaybackSourceLoader,
    'pendingStarts' | 'pendingPosition' | 'lastPosition' | 'armTrackStartupFade'
  >;
  diagnostics: Pick<PlaybackDiagnostics, 'pause' | 'resume' | 'failed'>;
  listening: Pick<
    ReturnType<typeof createListeningTracker>,
    'samplePlayback' | 'startPlaybackSession' | 'finalized' | 'resetPosition'
  >;
  isTransitioningTrackRef: ValueRef<boolean>;
  events: { historyRequest: number; resetProgress: () => void };
  stopTransition: () => void;
  cancelPending: () => void;
  getPlaybackPosition: () => number;
  play: (track: Track, position?: number, retry?: boolean) => void;
}

export function createPlaybackTransport({
  bindings,
  state,
  tasks,
  media,
  diagnostics,
  listening,
  isTransitioningTrackRef,
  events,
  stopTransition,
  cancelPending,
  getPlaybackPosition,
  play,
}: Transport) {
  const {
    currentTrackRef,
    isPlayingRef,
    setPlaybackIssue,
    setIsPlaying,
    setIsLoadingTrack,
    setCurrentTime,
  } = state;
  const { samplePlayback, startPlaybackSession } = listening;
  const { armTrackStartupFade } = media;
  function resetTransition() {
    bindings().cancelFade();
    isTransitioningTrackRef.current = false;
  }
  // Use the same explicit commands for the player, notification and widget.
  const pauseMainAudio = (cancelPendingPlayback = true) => {
    cancelPending();
    if (currentTrackRef.current) state.transition('paused');
    diagnostics.pause();
    const audio = bindings().audioRef.current;
    if (audio) media.pendingStarts.get(audio)?.();
    setPlaybackIssue((issue) => (issue ? { ...issue, autoResume: false } : null));
    tasks.pause(cancelPendingPlayback);
    stopTransition();
    resetTransition();
    audio?.pause();
    if (audio) cancelAudioStartupFade(audio);
    setIsPlaying(false);
    setIsLoadingTrack(false);
  };
  const resumeMainAudio = () => {
    tasks.prepareOnly = false;
    if (isYouTubeItemDisabled(currentTrackRef.current)) return;
    stopTransition();
    if (bindings().isSnippetPlayingRef.current) bindings().stopSnippetRef.current?.();
    const audio = bindings().audioRef.current;
    if (!audio) return;
    if (tasks.pending) {
      setIsLoadingTrack(true);
      return;
    }
    tasks.cancelScheduledRecovery();
    resetTransition();
    applyAudioVolume(audio, bindings().volumeRef.current, bindings().isMutedRef.current);
    if (!currentTrackRef.current && bindings().queueRef.current.length > 0) {
      play(bindings().queueRef.current[0]);
      return;
    }
    if (
      currentTrackRef.current &&
      (tasks.needsResolve || !audio.getAttribute('src') || audio.error)
    ) {
      play(currentTrackRef.current, getPlaybackPosition(), !!state.getSnapshot().playbackIssue);
      return;
    }
    const intent = ++tasks.intent;
    const requestId = tasks.requestId;
    const resumedTrack = currentTrackRef.current;
    // End-of-track sleep leaves a reusable source with an already closed session.
    if (resumedTrack && listening.finalized()) {
      events.historyRequest = -1;
      startPlaybackSession(resumedTrack, audio.ended ? 0 : audio.currentTime);
    }
    if (resumedTrack)
      diagnostics.resume(requestId, resumedTrack.id, detectTrackSource(resumedTrack));
    const loadId = tasks.loadId;
    const isCurrent = () =>
      intent === tasks.intent &&
      audio === bindings().audioRef.current &&
      requestId === tasks.requestId &&
      loadId === tasks.loadId;
    const started = () => {
      if (!isCurrent()) return;
      setIsPlaying(true);
    };
    const failed = (err: unknown) => {
      if (!isCurrent()) return;
      cancelAudioStartupFade(audio);
      state.transition('failed');
      diagnostics.failed('play-rejected');
      console.warn('[AudioContext] audio.play() failed:', err);
      setIsPlaying(false);
      setIsLoadingTrack(false);
    };
    try {
      armTrackStartupFade(audio, audio.currentTime);
      const pending = audio.play();
      if (pending) pending.then(started, failed);
      else started();
    } catch (err) {
      failed(err);
    }
  };
  const togglePlay = () => {
    invalidatePlaybackIntent();
    if (bindings().isWaveStartingRef.current) {
      bindings().stopWave();
      return;
    }
    if (isYouTubeItemDisabled(currentTrackRef.current)) return;
    const audio = bindings().audioRef.current;
    if (
      tasks.pending ||
      isTransitioningTrackRef.current ||
      isPlayingRef.current ||
      (audio && !audio.paused && !audio.ended)
    )
      pauseMainAudio();
    else resumeMainAudio();
  };
  // Precise Seek
  const seek = (seconds: number) => {
    invalidatePlaybackIntent();
    events.resetProgress();
    stopTransition();
    bindings().cancelFade();
    const targetDuration =
      state.getSnapshot().duration ||
      bindings().audioRef.current?.duration ||
      currentTrackRef.current?.duration ||
      0;
    if (!Number.isFinite(targetDuration) || targetDuration <= 0) return;
    const clamped = Math.max(0, Math.min(seconds, targetDuration));
    const audio = bindings().audioRef.current;
    if (audio) {
      cancelAudioStartupFade(audio);
      samplePlayback(audio);
      if (!bindings().isMutedRef.current) {
        audio.volume = bindings().volumeRef.current;
      }
      audio.currentTime = clamped;
      listening.resetPosition(clamped);
    }
    media.lastPosition = clamped;
    if (media.pendingPosition !== null) media.pendingPosition = clamped;
    setCurrentTime(clamped);
  };
  return { pauseMainAudio, resumeMainAudio, togglePlay, seek };
}
