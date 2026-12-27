import type { WaveQualityEvent } from './waveQuality.ts';
import type { WavePlaybackReason } from '../utils/waveFeedback';
import type { ShuffleCycle } from '../utils/shuffleCycle';
import type { PlaybackSession } from '../services/playbackSession';
import type { SleepTimerMode } from '../hooks/useSleepTimer';
import type { RepeatMode, Track, WaveMood } from '../types/index.ts';
import type { StateWriter } from './playbackState.ts';
export type ValueRef<T> = { current: T };
export interface PlaybackEngineDependencies {
  roomFollowerRef?: ValueRef<boolean>;
  initialPlayback?: PlaybackSession | null;
  setQueue: StateWriter<Track[]>;
  setQueueIndex: StateWriter<number>;
  queueRef: ValueRef<Track[]>;
  queueIndexRef: ValueRef<number>;
  repeatModeRef: ValueRef<RepeatMode>;
  isShuffleRef: ValueRef<boolean>;
  shuffleCycleRef: ValueRef<ShuffleCycle>;
  setIsWaveActive: StateWriter<boolean>;
  isWaveActiveRef: ValueRef<boolean>;
  isWaveStartingRef: ValueRef<boolean>;
  stopWave: () => void;
  waveMoodRef: ValueRef<WaveMood>;
  fetchMoreWaveTracks: () => Promise<void>;
  recordWavePlayback: (
    track: Track,
    playedSeconds: number,
    durationSeconds: number,
    reason?: WavePlaybackReason,
    mood?: WaveMood,
  ) => number | undefined;
  observeWavePlayback: (track: Track, playedSeconds: number) => void;
  personalListen?: (track: Track, kind: 'return' | 'listen') => void;
  observeWaveQuality?: (track: Track, event: WaveQualityEvent) => void;
  volumeRef: ValueRef<number>;
  isMutedRef: ValueRef<boolean>;
  crossfadeDurationRef: ValueRef<number>;
  isCrossfadingRef: ValueRef<boolean>;
  isScrobblingRef: ValueRef<boolean>;
  fadeIn: (durationSeconds: number) => void;
  cancelFade: () => void;
  shouldStopOnTrackEnd: () => boolean;
  sleepTimerModeRef: ValueRef<SleepTimerMode>;
  stopSnippetRef: ValueRef<() => void>;
  isSnippetPlayingRef: ValueRef<boolean>;
  audioRef: ValueRef<HTMLAudioElement | null>;
  playTrackRef: ValueRef<
    ((track: Track, newQueue?: Track[], fromWave?: boolean) => Promise<void> | void) | null
  >;
}
