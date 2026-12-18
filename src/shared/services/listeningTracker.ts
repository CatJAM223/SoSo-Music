import type { Track, WaveMood, PlaybackSessionUpdate } from '../types/index.ts';
import type { PlaybackOrigin } from '../types/tastePolicy.ts';
import { normalizePlaybackOrigin } from '../utils/tastePolicy.ts';
import {
  creditListeningTime,
  listeningThreshold,
  playedMediaDelta,
} from '../utils/listeningTime.ts';
import { getWavePlaybackFeedback, type WavePlaybackReason } from '../utils/waveFeedback.ts';
import { logWaveQuality, WaveQualityEpisode, type WaveQualityEvent } from './waveQuality.ts';
import { PlaybackLogger } from './playbackLogger.ts';

interface ListeningSession {
  id: string;
  track: Track;
  waveMood?: WaveMood;
  origin?: PlaybackOrigin;
  playedSeconds: number;
  startedAtMs?: number;
  dailyProgress: { day: string; throughSeconds: number }[];
  measuredDuration: number;
  repeated: boolean;
  savedSeconds: number;
  lastPosition: number;
  lastWallTime: number;
  finalized: boolean;
}

interface ListeningOptions {
  enabled: () => boolean;
  playbackFailed: () => boolean;
  waveMood: () => WaveMood | undefined;
  observeWavePlayback: (track: Track, seconds: number) => void;
  observeWaveQuality?: (track: Track, event: WaveQualityEvent) => void;
  recordWavePlayback: (
    track: Track,
    seconds: number,
    duration: number,
    reason: 'skip' | 'ended',
    mood?: WaveMood,
  ) => number | undefined;
  persist: (checkpoint: PlaybackSessionUpdate) => Promise<void>;
}

/** Counts actual media progress and finalizes each listen at most once. */
export function createListeningTracker(options: ListeningOptions, clock = () => performance.now()) {
  let current: ListeningSession | null = null;
  let qualityEpisode: WaveQualityEpisode | null = null;
  const startPlaybackSession = (track: Track, position = 0) => {
    const previous = current;
    const repeated =
      !!previous &&
      previous.playedSeconds >= listeningThreshold(previous.measuredDuration) &&
      (String(previous.track.id) === String(track.id) ||
        (!!track.recordingId && track.recordingId === previous.track.recordingId));
    current = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      track,
      waveMood: options.waveMood(),
      origin: normalizePlaybackOrigin(track.queueOrigin),
      playedSeconds: 0,
      dailyProgress: [],
      measuredDuration: track.duration,
      repeated,
      savedSeconds: 0,
      lastPosition: position,
      lastWallTime: clock(),
      finalized: false,
    };
    qualityEpisode = new WaveQualityEpisode(track, current.id, (event) => {
      logWaveQuality(event);
      options.observeWaveQuality?.(track, event);
    });
  };
  const samplePlayback = (audio: HTMLAudioElement, allowPaused = false) => {
    const session = current;
    if (!session || session.finalized) return;
    const now = clock();
    const position = audio.currentTime;
    const elapsed = Math.max(0, (now - session.lastWallTime) / 1000);
    const delta = playedMediaDelta(
      session.lastPosition,
      position,
      elapsed,
      audio.playbackRate,
      allowPaused || !audio.paused,
      audio.seeking,
    );
    if (Number.isFinite(audio.duration) && audio.duration > 0)
      session.measuredDuration = audio.duration;
    creditListeningTime(session, delta, audio.playbackRate);
    session.lastPosition = position;
    session.lastWallTime = now;
    options.observeWavePlayback(session.track, session.playedSeconds);
  };
  const savePlaybackSession = (
    force = false,
    final?: { completed: boolean; skipped: boolean; tasteNeutral: boolean },
  ) => {
    const session = current;
    if (!session || session.finalized || !options.enabled() || session.playedSeconds <= 0) return;
    const threshold = listeningThreshold(session.measuredDuration);
    const crossed = session.savedSeconds < threshold && session.playedSeconds >= threshold;
    if (!force && !crossed && session.playedSeconds - session.savedSeconds < 15) return;
    const previousSaved = session.savedSeconds;
    const seconds = session.playedSeconds;
    session.savedSeconds = session.playedSeconds;
    const checkpoint = {
      sessionId: session.id,
      origin: session.origin,
      track: { ...session.track, duration: session.measuredDuration },
      playedSeconds: seconds,
      startedAtMs: session.startedAtMs,
      dailyProgress: session.dailyProgress.map((entry) => ({ ...entry })),
      completed: final?.completed ?? false,
      skipped: final?.skipped ?? false,
      tasteNeutral: final?.tasteNeutral ?? false,
      repeated: session.repeated && seconds >= threshold,
    };
    // The session ID and cumulative progress make the retry safe even after a lost reply.
    const persist = async () => {
      try {
        await options.persist(checkpoint);
      } catch (error) {
        if (!final) throw error;
        await options.persist(checkpoint);
      }
    };
    void persist()
      .then(() => {
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('soso:stats-updated'));
      })
      .catch(() => {
        if (session.savedSeconds === seconds) session.savedSeconds = previousSaved;
        PlaybackLogger.warn('[AudioPlayer:Statistics] Listening checkpoint could not be saved', {
          sessionId: session.id,
          trackId: session.track.id,
          playedSeconds: session.playedSeconds,
        });
      });
  };
  const finishPlaybackSession = (
    audio: HTMLAudioElement,
    reachedEnd = false,
    reason: WavePlaybackReason | 'dislike' = 'interrupted',
  ) => {
    const session = current;
    if (!session || session.finalized) return;
    samplePlayback(audio, true);
    const duration =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : session.measuredDuration || session.track.duration;
    const playbackFailed = options.playbackFailed();
    // The library has committed the explicit dislike. The automatic advance is
    // neither a second skip nor a positive signal, even late in the song.
    if (reason === 'dislike') {
      savePlaybackSession(true, { completed: false, skipped: false, tasteNeutral: true });
      qualityEpisode?.finish(session.playedSeconds, duration, 'interrupted');
      session.finalized = true;
      return;
    }
    let outcome: WavePlaybackReason = playbackFailed ? 'error' : reachedEnd ? 'ended' : reason;
    const seconds = session.playedSeconds;
    // A restart in the last two seconds can finish a listen. Seeking there cannot.
    if (
      outcome === 'interrupted' &&
      duration > 0 &&
      duration - audio.currentTime <= 2 &&
      getWavePlaybackFeedback(seconds, duration, 'ended') > 0
    )
      outcome = 'ended';
    let reaction = 0;
    if (outcome === 'skip' || outcome === 'ended') {
      // The station knows whether this is a repeated brief skip of the same recording.
      const accepted = options.recordWavePlayback(
        session.track,
        seconds,
        duration,
        outcome,
        session.waveMood,
      );
      reaction = accepted ?? getWavePlaybackFeedback(seconds, duration, outcome);
      if (accepted === undefined && seconds < 2 && reaction < 0) reaction = 0;
    }
    savePlaybackSession(true, {
      completed: reaction > 0,
      skipped: outcome === 'skip' && reaction < 0,
      tasteNeutral: outcome === 'skip' && reaction === 0,
    });
    qualityEpisode?.finish(seconds, duration, outcome);
    session.finalized = true;
  };

  return {
    startPlaybackSession,
    samplePlayback,
    savePlaybackSession,
    finishPlaybackSession,
    started() {
      qualityEpisode?.started();
    },
    finalized() {
      return current?.finalized ?? false;
    },
    adoptMood(mood?: WaveMood) {
      if (current && mood && !current.waveMood) current.waveMood = mood;
    },
    resetPosition(position: number) {
      if (!current || current.finalized) return;
      current.lastPosition = position;
      current.lastWallTime = clock();
    },
  };
}
