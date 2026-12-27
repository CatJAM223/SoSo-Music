import { queueEntryKey } from '../utils/queueEntry.ts';
import type { StreamResolveFailure } from '../utils/streamResolveError.ts';
import type { Track } from '../types/index.ts';
import { DEFAULT_TRACK_DURATION } from '../context/audioTypes.ts';
import type { BufferedAudioRange } from '../utils/audioBuffer.ts';
import type { PlaybackSession } from './playbackSession.ts';

export type StateAction<T> = T | ((previous: T) => T);
export type StateWriter<T> = (value: StateAction<T>) => void;
export type TrackChangeDirection = 'previous' | 'next';
export interface PlaybackSnapshot {
  audioElement: HTMLAudioElement | null;
  playbackIssue: {
    kind: StreamResolveFailure;
    autoResume: boolean;
  } | null;
  currentTrack: Track | null;
  trackChangeDirection: TrackChangeDirection | undefined;
  isPlaying: boolean;
  isLoadingTrack: boolean;
  currentTime: number;
  duration: number;
  bufferedRanges: BufferedAudioRange[];
  playbackPhase: PlaybackPhase;
}

export type PlaybackPhase =
  | 'idle'
  | 'preparing'
  | 'playing'
  | 'paused'
  | 'buffering'
  | 'recovering'
  | 'waiting-network'
  | 'ended'
  | 'failed';

export function createPlaybackState(
  initial: PlaybackSession | null | undefined,
  mounted: () => boolean,
  changed: (key: keyof PlaybackSnapshot) => void,
) {
  let snapshot: PlaybackSnapshot = Object.freeze({
    audioElement: null,
    playbackIssue: null,
    currentTrack: initial?.track ?? null,
    trackChangeDirection: undefined,
    isPlaying: false,
    isLoadingTrack: false,
    currentTime: initial?.position ?? 0,
    duration: initial?.track.duration || DEFAULT_TRACK_DURATION,
    bufferedRanges: [],
    playbackPhase: initial?.track ? 'paused' : 'idle',
  });
  function update<K extends keyof PlaybackSnapshot>(key: K, value: PlaybackSnapshot[K]) {
    if (Object.is(snapshot[key], value)) return;
    snapshot = Object.freeze({ ...snapshot, [key]: value });
    changed(key);
  }
  function writer<K extends keyof PlaybackSnapshot>(key: K): StateWriter<PlaybackSnapshot[K]> {
    return (action) => {
      if (!mounted()) return;
      const value = typeof action === 'function' ? action(snapshot[key]) : action;
      if (key === 'isLoadingTrack' && value && snapshot.playbackPhase !== 'recovering')
        update('playbackPhase', 'preparing');
      update(key, value);
    };
  }
  function directionFor(next: Track | null, direction?: TrackChangeDirection) {
    const current = snapshot.currentTrack;
    return queueEntryKey(next ?? undefined) === queueEntryKey(current ?? undefined)
      ? snapshot.trackChangeDirection
      : current && next
        ? direction
        : undefined;
  }
  function setCurrentTrack(action: StateAction<Track | null>, direction?: TrackChangeDirection) {
    if (!mounted()) return;
    const next = typeof action === 'function' ? action(snapshot.currentTrack) : action;
    if (Object.is(snapshot.currentTrack, next)) return;
    snapshot = Object.freeze({
      ...snapshot,
      currentTrack: next,
      trackChangeDirection: directionFor(next, direction),
    });
    changed('currentTrack');
  }
  // Selection is one publication. A listener must never see the previous song's time or duration.
  function beginTrack(track: Track, position: number, direction?: TrackChangeDirection) {
    if (!mounted()) return;
    const different = snapshot.currentTrack !== track;
    snapshot = Object.freeze({
      ...snapshot,
      currentTrack: track,
      trackChangeDirection: directionFor(track, direction),
      currentTime: position,
      duration: track.duration || DEFAULT_TRACK_DURATION,
      isPlaying: false,
      isLoadingTrack: true,
      playbackPhase: snapshot.playbackPhase === 'recovering' ? 'recovering' : 'preparing',
    });
    changed(different ? 'currentTrack' : 'isLoadingTrack');
  }
  return {
    getSnapshot: () => snapshot,
    currentTrackRef: {
      get current() {
        return snapshot.currentTrack;
      },
    },
    isPlayingRef: {
      get current() {
        return snapshot.isPlaying;
      },
    },
    setCurrentTrack,
    beginTrack,
    setAudioElement: writer('audioElement'),
    setPlaybackIssue: writer('playbackIssue'),
    setIsPlaying: writer('isPlaying'),
    setIsLoadingTrack: writer('isLoadingTrack'),
    setCurrentTime: writer('currentTime'),
    setDuration: writer('duration'),
    setBufferedRanges: writer('bufferedRanges'),
    transition: writer('playbackPhase'),
  };
}
