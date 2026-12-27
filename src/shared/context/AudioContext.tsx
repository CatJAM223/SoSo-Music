import { measureTrack } from '../services/measureTrack';
import { PlaybackIssueNotice } from '../components/PlaybackIssueNotice';
import {
  createContext,
  useContext,
  useRef,
  useCallback,
  useMemo,
  FC,
  ReactNode,
  useEffect,
  useState,
} from 'react';
import { Track } from '../types';
import { isPlayableDirectAudioUrl } from '../utils/audioUrlValidator';
import { readQueueEntryId } from '../utils/queueEntry';
import { emitToast } from './ToastContext';
import {
  AudioProgressContextType,
  AudioStateContextType,
  AudioControlsContextType,
} from './audioTypes';
export * from './audioTypes';
export { isPlayableDirectAudioUrl };

import { readPlaybackSession } from '../services/playbackSession';
import { usePlaybackPersistence } from '../hooks/usePlaybackPersistence';
import { useQueueManager } from '../hooks/useQueueManager';
import { trackVolumeNormalization } from '../services/trackVolumeNormalization';
import { useAudioSettings } from '../hooks/useAudioSettings';
import { useWaveEngine, type UseWaveEngineOptions } from '../hooks/useWaveEngine';
import { useLibraryManager } from '../hooks/useLibraryManager';
import { useSleepTimer } from '../hooks/useSleepTimer';
import { useSnippetController } from '../hooks/useSnippetController';
import { useAudioPlayerCore } from '../hooks/useAudioPlayerCore';
import { useDiscordRpc } from '../hooks/useDiscordRpc';
import { usePlaybackCommands } from '../hooks/usePlaybackCommands';
import { useDesktopWidgetSync } from '../hooks/useDesktopWidgetSync';
import { useAudioKeyboardShortcuts } from '../hooks/useAudioKeyboardShortcuts';

export const AudioStateContext = createContext<AudioStateContextType | undefined>(undefined);
const AudioProgressContext = createContext<AudioProgressContextType | undefined>(undefined);
export const AudioControlsContext = createContext<AudioControlsContextType | undefined>(undefined);
const SnippetProgressContext = createContext(0);
export const useSnippetProgress = () => useContext(SnippetProgressContext);

export const AudioProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const [initialPlayback] = useState(readPlaybackSession);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const snippetAudioRef = useRef<HTMLAudioElement | null>(null);
  const roomFollowerRef = useRef(false);
  const setRoomFollower = useCallback((enabled: boolean) => {
    roomFollowerRef.current = enabled;
  }, []);
  const playTrackRef = useRef<
    ((track: Track, newQueue?: Track[], fromWave?: boolean) => Promise<void> | void) | null
  >(null);
  const stopSnippetRef = useRef<() => void>(() => {});
  const isSnippetPlayingRef = useRef<boolean>(false);
  const wavePlaybackRef = useRef<UseWaveEngineOptions['wavePlaybackRef']['current']>(null);

  // 1. Queue management
  const queueManager = useQueueManager(initialPlayback);

  // 2. Audio settings, volume, muting, fader, normalizer, scrobble flags
  const audioSettings = useAudioSettings({ audioRef, snippetAudioRef });

  useEffect(
    () =>
      window.desktopAPI?.onTrackLoudness?.((data) => {
        trackVolumeNormalization().remember({ id: data.trackId, source: 'youtube' }, data.gainDb, {
          provisional: true,
        });
      }),
    [],
  );

  // 3. Sleep timer
  const handleSleepTimerExpire = useCallback(() => {
    const audio = audioRef.current;
    if (audio && !audio.paused) {
      audioSettings.fadeOut(2.5, () => {
        if (audioRef.current) audioRef.current.pause();
        emitToast('Таймер сна: воспроизведение остановлено. Приятных снов! 😴', 'info', 5000);
      });
    }
  }, [audioSettings]);

  const sleepTimer = useSleepTimer({ onTimerExpire: handleSleepTimerExpire });

  // 4. Wave engine
  const { setRepeatMode, setIsShuffle } = queueManager;
  const resetWaveQueueModes = useCallback(() => {
    setRepeatMode('off');
    setIsShuffle(false);
  }, [setRepeatMode, setIsShuffle]);
  const waveEngine = useWaveEngine({
    queueRef: queueManager.queueRef,
    queueIndexRef: queueManager.queueIndexRef,
    setQueue: queueManager.setQueue,
    setQueueIndex: queueManager.setQueueIndex,
    playTrackRef,
    wavePlaybackRef,
    resetWaveQueueModes,
  });

  // 5. Core audio player (HTML5 Audio, HLS, streams, events, queue progression)
  const playerCore = useAudioPlayerCore({
    roomFollowerRef,
    initialPlayback,
    setQueue: queueManager.setQueue,
    setQueueIndex: queueManager.setQueueIndex,
    queueRef: queueManager.queueRef,
    queueIndexRef: queueManager.queueIndexRef,
    repeatModeRef: queueManager.repeatModeRef,
    isShuffleRef: queueManager.isShuffleRef,
    shuffleCycleRef: queueManager.shuffleCycleRef,
    setIsWaveActive: waveEngine.setIsWaveActive,
    isWaveActiveRef: waveEngine.isWaveActiveRef,
    isWaveStartingRef: waveEngine.isWaveStartingRef,
    stopWave: waveEngine.stopWave,
    waveMoodRef: waveEngine.waveMoodRef,
    fetchMoreWaveTracks: waveEngine.fetchMoreWaveTracks,
    recordWavePlayback: waveEngine.recordWavePlayback,
    personalListen: waveEngine.personalListen,
    observeWavePlayback: waveEngine.observeWavePlayback,
    observeWaveQuality: waveEngine.observeWaveQuality,
    volumeRef: audioSettings.volumeRef,
    isMutedRef: audioSettings.isMutedRef,
    crossfadeDurationRef: audioSettings.crossfadeDurationRef,
    isCrossfadingRef: audioSettings.isCrossfadingRef,
    isScrobblingRef: audioSettings.isScrobblingRef,
    fadeIn: audioSettings.fadeIn,
    cancelFade: audioSettings.cancelFade,
    shouldStopOnTrackEnd: sleepTimer.shouldStopOnTrackEnd,
    sleepTimerModeRef: sleepTimer.sleepTimerModeRef,
    stopSnippetRef,
    isSnippetPlayingRef,
    audioRef,
    playTrackRef,
  });

  // 6. Library manager (likes, dislikes, albums, artists, offline cache)
  const libraryManager = useLibraryManager({
    currentTrackRef: playerCore.currentTrackRef,
    nextTrack: playerCore.nextTrack,
    onDislike: waveEngine.handleWaveDislike,
    onUndislike: waveEngine.handleWaveUndislike,
    onLike: waveEngine.handleWaveLike,
  });

  useEffect(() => {
    wavePlaybackRef.current = {
      currentTrackRef: playerCore.currentTrackRef,
      isTrackDisliked: libraryManager.isTrackDisliked,
      prepareWaveMix: playerCore.prepareWaveMix,
      refreshWaveContinuation: playerCore.refreshWaveContinuation,
    };
    return () => {
      wavePlaybackRef.current = null;
    };
  }, [
    playerCore.currentTrackRef,
    playerCore.prepareWaveMix,
    playerCore.refreshWaveContinuation,
    libraryManager.isTrackDisliked,
  ]);

  const { getPlaybackPosition: getPlaybackTime, pauseMainAudio, seek, playTrack } = playerCore;
  const { clearQueue: clearQueueExcept } = queueManager;
  const getEndedPlaybackEntryId = useCallback(
    () =>
      audioRef.current?.ended
        ? readQueueEntryId(playerCore.currentTrackRef.current ?? undefined)
        : undefined,
    [playerCore.currentTrackRef],
  );
  const getPlaybackSnapshot = useCallback(() => {
    const track = playerCore.currentTrackRef.current;
    return track
      ? {
          track,
          position: getPlaybackTime(),
          queue: queueManager.queueRef.current,
          queueIndex: queueManager.queueIndexRef.current,
          repeatMode: queueManager.repeatModeRef.current,
          isShuffle: queueManager.isShuffleRef.current,
        }
      : null;
  }, [
    playerCore.currentTrackRef,
    getPlaybackTime,
    queueManager.queueRef,
    queueManager.queueIndexRef,
    queueManager.repeatModeRef,
    queueManager.isShuffleRef,
  ]);
  useEffect(() => {
    const track = playerCore.currentTrack,
      audio = playerCore.audioElement;
    if (track && audio && playerCore.isPlaying) return measureTrack(audio, track);
  }, [playerCore.currentTrack, playerCore.audioElement, playerCore.isPlaying]);
  usePlaybackPersistence({
    audio: playerCore.audioElement,
    getSnapshot: getPlaybackSnapshot,
    track: playerCore.currentTrack,
    queue: queueManager.queue,
    queueIndex: queueManager.queueIndex,
    repeatMode: queueManager.repeatMode,
    isShuffle: queueManager.isShuffle,
  });

  const pauseForSnippet = useCallback(() => pauseMainAudio(false), [pauseMainAudio]);

  // 7. Snippet preview controller (10-second modal and player)
  const snippetController = useSnippetController({
    snippetAudioRef,
    volumeRef: audioSettings.volumeRef,
    isMutedRef: audioSettings.isMutedRef,
    onPauseMainAudio: pauseForSnippet,
    resolvedStreamCache: playerCore.resolvedStreamCache,
    loadStreamIntoAudio: playerCore.loadStreamIntoAudio,
    streamRequestIdRef: playerCore.streamRequestIdRef,
  });

  useEffect(() => {
    stopSnippetRef.current = snippetController.stopSnippet;
    isSnippetPlayingRef.current = snippetController.isSnippetPlaying;
  }, [snippetController.stopSnippet, snippetController.isSnippetPlaying]);

  // Clear queue helper (preserves current playing track)
  const clearQueue = useCallback(() => {
    return clearQueueExcept(playerCore.currentTrackRef.current);
  }, [clearQueueExcept, playerCore.currentTrackRef]);

  // 8. Discord RPC synchronization
  useDiscordRpc({
    currentTrack: playerCore.currentTrack,
    isPlaying: playerCore.isPlaying,
    duration: playerCore.duration,
    audio: playerCore.audioElement,
  });

  const { userNext, userPrev, userSeek, userToggle, setRoomControlHandler } = usePlaybackCommands(
    playerCore,
    waveEngine,
  );

  useEffect(() => {
    if (window.location.hash === '#/widget') return;
    return window.desktopAPI?.onSharedListenTrack?.((track) => {
      void playTrack(track, [track]);
    });
  }, [playTrack]);

  // 10. Desktop Mini-Widget Synchronization
  useDesktopWidgetSync({
    audio: playerCore.audioElement,
    currentTrack: playerCore.currentTrack,
    currentTrackRef: playerCore.currentTrackRef,
    isPlaying: playerCore.isPlaying,
    isPlayingRef: playerCore.isPlayingRef,
    duration: playerCore.duration,
    likedTrackIds: libraryManager.likedTrackIds,
    volume: audioSettings.volume,
    audioRef,
    togglePlay: userToggle,
    nextTrack: userNext,
    prevTrack: userPrev,
    seek: userSeek,
    setVolume: audioSettings.setVolume,
    toggleLike: libraryManager.toggleLike,
  });

  // 11. Global Keyboard Shortcuts
  useAudioKeyboardShortcuts({
    togglePlay: userToggle,
    seek: userSeek,
    setVolume: audioSettings.setVolume,
    volume: audioSettings.volume,
    nextTrack: userNext,
    prevTrack: userPrev,
    audioRef,
  });

  // Context Values
  const progressValue = useMemo<AudioProgressContextType>(
    () => ({
      currentTime: playerCore.currentTime,
      duration: playerCore.duration,
      bufferedRanges: playerCore.bufferedRanges,
    }),
    [playerCore.currentTime, playerCore.duration, playerCore.bufferedRanges],
  );

  const stateValue = useMemo<AudioStateContextType>(
    () => ({
      currentTrack: playerCore.currentTrack,
      trackChangeDirection: playerCore.trackChangeDirection,
      playbackPhase: playerCore.playbackPhase,
      isPlaying: playerCore.isPlaying,
      isLoadingTrack: playerCore.isLoadingTrack || waveEngine.isWaveStarting,
      volume: audioSettings.volume,
      isMuted: audioSettings.isMuted,
      repeatMode: queueManager.repeatMode,
      isShuffle: queueManager.isShuffle,
      queue: queueManager.queue,
      shuffledUpcomingIndices: queueManager.shuffledUpcomingIndices,
      queueIndex: queueManager.queueIndex,
      isWaveActive: waveEngine.isWaveActive,
      isWaveStarting: waveEngine.isWaveStarting,
      waveMood: waveEngine.waveMood,
      waveSource: waveEngine.waveSource,
      waveHiddenArtists: waveEngine.waveHiddenArtists,
      snippetTrack: snippetController.snippetTrack,
      isSnippetPlaying: snippetController.isSnippetPlaying,
      likedTrackIds: libraryManager.likedTrackIds,
      dislikedTrackIds: libraryManager.dislikedTrackIds,
      savedAlbumIds: libraryManager.savedAlbumIds,
      followedArtistIds: libraryManager.followedArtistIds,
      cachedTrackIds: libraryManager.cachedTrackIds,
      isVolumeNormalizationEnabled: audioSettings.isVolumeNormalizationEnabled,
      crossfadeDuration: audioSettings.crossfadeDuration,
      isScrobblingEnabled: audioSettings.isScrobblingEnabled,
      sleepTimerRemaining: sleepTimer.sleepTimerRemaining,
      sleepTimerMode: sleepTimer.sleepTimerMode,
    }),
    [
      playerCore.currentTrack,
      playerCore.trackChangeDirection,
      playerCore.playbackPhase,
      playerCore.isPlaying,
      playerCore.isLoadingTrack,
      waveEngine.isWaveStarting,
      audioSettings.volume,
      audioSettings.isMuted,
      queueManager.repeatMode,
      queueManager.isShuffle,
      queueManager.queue,
      queueManager.shuffledUpcomingIndices,
      queueManager.queueIndex,
      waveEngine.isWaveActive,
      waveEngine.waveMood,
      waveEngine.waveSource,
      waveEngine.waveHiddenArtists,
      snippetController.snippetTrack,
      snippetController.isSnippetPlaying,
      libraryManager.likedTrackIds,
      libraryManager.dislikedTrackIds,
      libraryManager.savedAlbumIds,
      libraryManager.followedArtistIds,
      libraryManager.cachedTrackIds,
      audioSettings.isVolumeNormalizationEnabled,
      audioSettings.crossfadeDuration,
      audioSettings.isScrobblingEnabled,
      sleepTimer.sleepTimerRemaining,
      sleepTimer.sleepTimerMode,
    ],
  );

  const controlsValue = useMemo<AudioControlsContextType>(
    () => ({
      startWave: waveEngine.startWave,
      startTrackMix: waveEngine.startTrackMix,
      changeWaveMood: waveEngine.changeWaveMood,
      hideWaveArtist: waveEngine.hideWaveArtist,
      unhideWaveArtist: waveEngine.unhideWaveArtist,
      setWaveSource: waveEngine.setWaveSource,
      waveSearchOptions: waveEngine.waveSearchOptions,
      stopWave: waveEngine.stopWave,
      dislikeTrack: libraryManager.dislikeTrack,
      undislikeTrack: libraryManager.undislikeTrack,
      isTrackDisliked: libraryManager.isTrackDisliked,
      refreshDislikedTracks: libraryManager.refreshDislikedTracks,
      playTrack,
      togglePlay: userToggle,
      pausePlayback: pauseMainAudio,
      selectPausedTrack: playerCore.selectPausedTrack,
      preparePlayback: playerCore.preparePlayback,
      isPlaybackReady: playerCore.isPlaybackReady,
      getPlaybackDuration: () => audioRef.current?.duration ?? 0,
      getEndedPlaybackEntryId,
      resumePlayback: playerCore.resumeMainAudio,
      setRoomFollower,
      setRoomControlHandler,
      seekPlayback: seek,
      getPlaybackTime,
      seek: userSeek,
      setVolume: audioSettings.setVolume,
      toggleMute: audioSettings.toggleMute,
      nextTrack: userNext,
      prevTrack: userPrev,
      setRepeatMode: queueManager.setRepeatMode,
      cycleRepeatMode: queueManager.cycleRepeatMode,
      toggleShuffle: queueManager.toggleShuffle,
      addToQueue: queueManager.addToQueue,
      insertIntoQueue: queueManager.insertIntoQueue,
      playNext: queueManager.playNext,
      removeFromQueue: queueManager.removeFromQueue,
      clearQueue,
      reorderQueue: queueManager.reorderQueue,
      shuffleUpcomingQueue: queueManager.shuffleUpcomingQueue,
      replaceUpcomingQueue: queueManager.replaceUpcomingQueue,
      previewSnippet: snippetController.previewSnippet,
      toggleSnippetPlay: snippetController.toggleSnippetPlay,
      seekSnippet: snippetController.seekSnippet,
      stopSnippet: snippetController.stopSnippet,
      toggleLike: libraryManager.toggleLike,
      refreshLikedTracks: libraryManager.refreshLikedTracks,
      toggleSaveAlbum: libraryManager.toggleSaveAlbum,
      refreshSavedAlbums: libraryManager.refreshSavedAlbums,
      isAlbumSaved: libraryManager.isAlbumSaved,
      toggleVolumeNormalization: audioSettings.toggleVolumeNormalization,
      setCrossfadeDuration: audioSettings.setCrossfadeDuration,
      toggleScrobbling: audioSettings.toggleScrobbling,
      toggleFollowArtist: libraryManager.toggleFollowArtist,
      refreshFollowedArtists: libraryManager.refreshFollowedArtists,
      isArtistFollowed: libraryManager.isArtistFollowed,
      setSleepTimer: sleepTimer.setSleepTimer,
      cacheTrackForOffline: libraryManager.cacheTrackForOffline,
      removeOfflineCachedTrack: libraryManager.removeOfflineCachedTrack,
      isOfflineCached: libraryManager.isOfflineCached,
      refreshCachedTracks: libraryManager.refreshCachedTracks,
    }),
    [
      waveEngine.startWave,
      waveEngine.startTrackMix,
      waveEngine.changeWaveMood,
      waveEngine.hideWaveArtist,
      waveEngine.unhideWaveArtist,
      waveEngine.setWaveSource,
      waveEngine.waveSearchOptions,
      waveEngine.stopWave,
      libraryManager.dislikeTrack,
      libraryManager.undislikeTrack,
      libraryManager.isTrackDisliked,
      libraryManager.refreshDislikedTracks,
      playTrack,
      userToggle,
      userNext,
      userPrev,
      userSeek,
      setRoomControlHandler,
      pauseMainAudio,
      playerCore.selectPausedTrack,
      playerCore.preparePlayback,
      playerCore.isPlaybackReady,
      getEndedPlaybackEntryId,
      playerCore.resumeMainAudio,
      setRoomFollower,

      getPlaybackTime,
      seek,
      audioSettings.setVolume,
      audioSettings.toggleMute,
      queueManager.setRepeatMode,
      queueManager.cycleRepeatMode,
      queueManager.toggleShuffle,
      queueManager.addToQueue,
      queueManager.insertIntoQueue,
      queueManager.playNext,
      queueManager.removeFromQueue,
      clearQueue,
      queueManager.reorderQueue,
      queueManager.shuffleUpcomingQueue,
      queueManager.replaceUpcomingQueue,
      snippetController.previewSnippet,
      snippetController.toggleSnippetPlay,
      snippetController.seekSnippet,
      snippetController.stopSnippet,
      libraryManager.toggleLike,
      libraryManager.refreshLikedTracks,
      libraryManager.toggleSaveAlbum,
      libraryManager.refreshSavedAlbums,
      libraryManager.isAlbumSaved,
      audioSettings.toggleVolumeNormalization,
      audioSettings.setCrossfadeDuration,
      audioSettings.toggleScrobbling,
      libraryManager.toggleFollowArtist,
      libraryManager.refreshFollowedArtists,
      libraryManager.isArtistFollowed,
      sleepTimer.setSleepTimer,
      libraryManager.cacheTrackForOffline,
      libraryManager.removeOfflineCachedTrack,
      libraryManager.isOfflineCached,
      libraryManager.refreshCachedTracks,
    ],
  );

  return (
    <AudioControlsContext.Provider value={controlsValue}>
      <AudioStateContext.Provider value={stateValue}>
        <AudioProgressContext.Provider value={progressValue}>
          <SnippetProgressContext.Provider value={snippetController.snippetProgress}>
            {children}
            <PlaybackIssueNotice
              issue={playerCore.playbackIssue}
              onRetry={playerCore.resumeMainAudio}
              onPause={pauseMainAudio}
            />
          </SnippetProgressContext.Provider>
        </AudioProgressContext.Provider>
      </AudioStateContext.Provider>
    </AudioControlsContext.Provider>
  );
};

export const useAudioState = (): AudioStateContextType => {
  const context = useContext(AudioStateContext);
  if (!context) {
    throw new Error('useAudioState must be used within an AudioProvider');
  }
  return context;
};

export const useAudioProgress = (): AudioProgressContextType => {
  const context = useContext(AudioProgressContext);
  if (!context) {
    throw new Error('useAudioProgress must be used within an AudioProvider');
  }
  return context;
};

export const useAudioControls = (): AudioControlsContextType => {
  const context = useContext(AudioControlsContext);
  if (!context) {
    throw new Error('useAudioControls must be used within an AudioProvider');
  }
  return context;
};
