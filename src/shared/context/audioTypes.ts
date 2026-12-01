import type { MusicSource, RepeatMode, Track, WaveMood } from '../types';
import type { WaveNovelty, WaveSearchOptions } from '../types/wavePolicy.ts';
import type { BufferedAudioRange } from '../utils/audioBuffer';

export const SNIPPET_DURATION = 10; // 10 seconds snippet
export const DEFAULT_TRACK_DURATION = 180; // 3 minutes fallback when duration is unknown
export const STREAM_URL_MAX_AGE_MS = 7 * 60 * 1000; // 7 minutes — stream URL TTL

export interface AudioProgressContextType {
  currentTime: number;
  duration: number;
  bufferedRanges: BufferedAudioRange[];
  snippetProgress: number; // 0 to 1
}

export interface AudioStateContextType {
  // Current track & playback state (infrequent updates)
  currentTrack: Track | null;
  trackChangeDirection?: import('../services/playbackEngine').TrackChangeDirection;
  playbackPhase: import('../services/playbackEngine').PlaybackPhase;
  isPlaying: boolean;
  isLoadingTrack: boolean;
  volume: number;
  isMuted: boolean;
  repeatMode: RepeatMode;
  isShuffle: boolean;

  // Queue
  queue: Track[];
  queueIndex: number;
  shuffledUpcomingIndices: number[];

  // My Wave (Моя волна)
  isWaveActive: boolean;
  isWaveStarting: boolean;
  waveMood: WaveMood;
  waveSource: MusicSource;
  waveNovelty?: WaveNovelty;
  waveHiddenArtists: ReadonlyArray<{ key: string; name: string }>;

  // Snippet preview (10-second clip)
  snippetTrack: Track | null;
  isSnippetPlaying: boolean;

  // Liked tracks
  likedTrackIds: Set<string>;

  // Disliked tracks (Local Smart Filter)
  dislikedTrackIds: Set<string>;

  // Saved albums
  savedAlbumIds: Set<string>;

  // Audio settings & enhancements
  isVolumeNormalizationEnabled: boolean;
  crossfadeDuration: number;
  isScrobblingEnabled: boolean;

  // Followed artists
  followedArtistIds: Set<string>;

  // Sleep Timer
  sleepTimerRemaining: number | null; // seconds remaining, or null
  sleepTimerMode: 'off' | '15' | '30' | '45' | '60' | 'end_of_track';

  // Offline Caching
  cachedTrackIds: Set<string>;
}

export interface AudioControlsContextType {
  // Wave actions
  setWaveSource: (source: MusicSource) => void;
  setWaveNovelty: (value: WaveNovelty) => void;
  waveSearchOptions: (mood: WaveMood, source: MusicSource) => WaveSearchOptions;
  startWave: (mood?: WaveMood, seedTrack?: Track) => Promise<void>;
  startTrackMix: (track: Track) => Promise<void>;
  changeWaveMood: (mood: WaveMood) => Promise<void>;
  hideWaveArtist: (artist: string) => void;
  unhideWaveArtist: (key: string) => void;
  stopWave: () => void;

  // Dislike actions
  dislikeTrack: (track: Track) => Promise<boolean>;
  undislikeTrack: (trackId: string | number) => Promise<boolean>;
  isTrackDisliked: (trackId: string | number) => boolean;
  refreshDislikedTracks: () => Promise<void>;

  // Playback actions
  playTrack: (
    track: Track,
    newQueue?: Track[],
    fromWave?: boolean,
    resumePosition?: number,
    origin?: import('../types/tastePolicy').PlaybackOrigin,
  ) => void;
  togglePlay: () => void;
  pausePlayback: () => void;
  selectPausedTrack: (track: Track, queue: Track[], position: number) => void;
  preparePlayback: (track: Track, queue: Track[], position: number) => void;
  isPlaybackReady: () => boolean;
  getEndedPlaybackEntryId: () => string | undefined;
  resumePlayback: () => void | Promise<void>;
  setRoomFollower: (enabled: boolean) => void;
  setRoomControlHandler: (handler: ((action: string, position?: number) => void) | null) => void;
  seekPlayback: (seconds: number) => void;
  getPlaybackTime: () => number;
  seek: (seconds: number) => void;
  setVolume: (vol: number) => void;
  toggleMute: () => void;
  nextTrack: () => void;
  prevTrack: () => void;
  setRepeatMode: (mode: RepeatMode) => void;
  cycleRepeatMode: () => void;
  toggleShuffle: () => void;

  // Queue actions
  addToQueue: (track: Track) => void;
  insertIntoQueue: (track: Track, atIndex?: number) => void;
  playNext: (track: Track) => (() => boolean) | void;
  removeFromQueue: (index: number) => (() => boolean) | void;
  clearQueue: () => (() => boolean) | void;
  reorderQueue: (fromIndex: number, toIndex: number) => void;
  shuffleUpcomingQueue: () => void;
  replaceUpcomingQueue: (tracks: Track[]) => void;

  // Snippet actions
  previewSnippet: (track: Track) => void;
  toggleSnippetPlay: () => void;
  seekSnippet: (fraction: number) => void;
  stopSnippet: () => void;

  // Liked actions
  toggleLike: (track: Track) => Promise<boolean>;
  refreshLikedTracks: () => Promise<void>;

  // Saved albums actions
  toggleSaveAlbum: (album: any) => Promise<boolean>;
  refreshSavedAlbums: () => Promise<void>;
  isAlbumSaved: (albumId: string | number) => boolean;

  // Audio settings & enhancements
  toggleVolumeNormalization: () => void;
  setCrossfadeDuration: (seconds: number) => void;
  toggleScrobbling: () => void;

  // Followed artists
  toggleFollowArtist: (artist: {
    id: string | number;
    name: string;
    picture_url?: string;
  }) => Promise<boolean>;
  refreshFollowedArtists: () => Promise<void>;
  isArtistFollowed: (artistId: string | number) => boolean;

  // Sleep Timer
  setSleepTimer: (mode: 'off' | '15' | '30' | '45' | '60' | 'end_of_track') => void;

  // Offline Caching
  cacheTrackForOffline: (track: Track) => Promise<boolean>;
  removeOfflineCachedTrack: (
    trackId: string | number,
    source?: Track['source'],
  ) => Promise<boolean>;
  isOfflineCached: (trackId: string | number, source?: Track['source']) => boolean;
  refreshCachedTracks: () => Promise<void>;
}

export type AudioContextType = AudioStateContextType &
  AudioProgressContextType &
  AudioControlsContextType;
