import { useCallback, useRef } from 'react';
import { personalWave } from '../services/wavePersonal';
import { readTastePolicy } from './useTastePolicy';
import { isTasteEligible } from '../utils/tastePolicy';
import { useMediaSessionIntegration } from './useMediaSessionIntegration';
import type { useAudioPlayerCore } from './useAudioPlayerCore';
import type { useWaveEngine } from './useWaveEngine';

type Player = Pick<
  ReturnType<typeof useAudioPlayerCore>,
  | 'togglePlay'
  | 'nextTrack'
  | 'prevTrack'
  | 'seek'
  | 'pauseMainAudio'
  | 'resumeMainAudio'
  | 'currentTrackRef'
  | 'getPlaybackPosition'
  | 'currentTrack'
  | 'isPlaying'
  | 'isLoadingTrack'
  | 'duration'
>;
type Wave = Pick<ReturnType<typeof useWaveEngine>, 'isWaveActiveRef' | 'waveMoodRef'>;

// Local commands and remote room commands share one routing decision across all input devices.
export function usePlaybackCommands(playerCore: Player, { isWaveActiveRef, waveMoodRef }: Wave) {
  const {
    togglePlay,
    nextTrack,
    prevTrack,
    seek,
    pauseMainAudio,
    currentTrackRef,
    getPlaybackPosition: getPlaybackTime,
  } = playerCore;
  const roomControlHandler = useRef<((action: string, position?: number) => void) | null>(null);
  const setRoomControlHandler = useCallback(
    (handler: ((action: string, position?: number) => void) | null) => {
      roomControlHandler.current = handler;
    },
    [],
  );
  const userToggle = useCallback(() => {
    if (roomControlHandler.current) roomControlHandler.current('toggle');
    else togglePlay();
  }, [togglePlay]);
  const userNext = useCallback(() => {
    if (roomControlHandler.current) roomControlHandler.current('next');
    else nextTrack();
  }, [nextTrack]);
  const userPrev = useCallback(() => {
    if (roomControlHandler.current) roomControlHandler.current('previous');
    else prevTrack();
  }, [prevTrack]);
  const userSeek = useCallback(
    (position: number) => {
      if (roomControlHandler.current) roomControlHandler.current('seek', position);
      else {
        const track = currentTrackRef.current;
        const delta = position - getPlaybackTime();
        if (
          track &&
          isWaveActiveRef.current &&
          Math.abs(delta) > 15 &&
          isTasteEligible(track, readTastePolicy())
        )
          personalWave.rate(track, waveMoodRef.current, delta < 0 ? 0.3 : -0.1, 'seek');
        seek(position);
      }
    },
    [seek, currentTrackRef, getPlaybackTime, isWaveActiveRef, waveMoodRef],
  );
  useMediaSessionIntegration({
    currentTrack: playerCore.currentTrack,
    isPlaying: playerCore.isPlaying,
    isLoadingTrack: playerCore.isLoadingTrack,
    duration: playerCore.duration,
    getCurrentTime: getPlaybackTime,
    onPlay: () =>
      roomControlHandler.current
        ? roomControlHandler.current('play')
        : playerCore.resumeMainAudio(),
    onPause: () =>
      roomControlHandler.current ? roomControlHandler.current('pause') : pauseMainAudio(),
    onNext: userNext,
    onPrev: userPrev,
    onSeek: userSeek,
  });

  return { userNext, userPrev, userSeek, userToggle, setRoomControlHandler };
}
