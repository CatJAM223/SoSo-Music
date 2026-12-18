import Hls from 'hls.js';
import { AudioCrossfade } from './audioCrossfade.ts';
import { audioCacheService } from './audioCacheService.ts';
import { createPlayerAudio, releasePlayerAudio } from './createPlayerAudio.ts';
import { shouldTriggerNearEndFade } from '../utils/crossfade.ts';
import {
  applyAudioVolume,
  cancelAudioStartupFade,
  hasAudioStartupFade,
} from '../utils/audioVolume.ts';
import { watchAudioStartup } from '../utils/audioStartup.ts';
import type { PlaybackEngineDependencies, ValueRef } from './playbackBindings.ts';
import type { PreparedAudio } from './preparedAudio.ts';

type Bindings = Pick<
  PlaybackEngineDependencies,
  | 'volumeRef'
  | 'isMutedRef'
  | 'crossfadeDurationRef'
  | 'isCrossfadingRef'
  | 'audioRef'
  | 'fadeIn'
  | 'roomFollowerRef'
  | 'isWaveActiveRef'
  | 'repeatModeRef'
  | 'sleepTimerModeRef'
>;
type Prepared = NonNullable<ReturnType<PreparedAudio['take']>>;
interface TransitionOwner {
  bindings: () => Bindings;
  loadId: () => number;
  hls: ValueRef<Hls | null>;
  pendingStarts: Map<HTMLAudioElement, () => void>;
  setAudioElement: (audio: HTMLAudioElement) => void;
  armFade: (audio: HTMLAudioElement) => boolean;
  started: () => void;
  failed: (failedLoad?: true, position?: number, kind?: 'timeout') => void;
}

export function createTrackTransitions(owner: TransitionOwner) {
  const fade = new AudioCrossfade();
  let automatic = false;
  const volume = () => {
    const { volumeRef, isMutedRef } = owner.bindings();
    return isMutedRef.current ? 0 : volumeRef.current;
  };
  function stop() {
    automatic = false;
    fade.stop();
    owner.bindings().isCrossfadingRef.current = false;
  }
  function nearEnd(audio: HTMLAudioElement, hasNext: () => boolean) {
    const deps = owner.bindings();
    if (
      deps.roomFollowerRef?.current ||
      !shouldTriggerNearEndFade(
        audio.currentTime,
        audio.duration,
        deps.crossfadeDurationRef.current,
        deps.isCrossfadingRef.current,
        {
          isPlaying: !audio.paused,
          repeatOne: !deps.isWaveActiveRef.current && deps.repeatModeRef.current === 'one',
          stopAtEnd: deps.sleepTimerModeRef.current === 'end_of_track',
        },
      ) ||
      !hasNext()
    )
      return false;
    deps.isCrossfadingRef.current = true;
    automatic = true;
    return true;
  }

  // Keep the outgoing element and its URL alive until the new decoder is audible.
  function begin(audio: HTMLAudioElement) {
    const overlap = automatic;
    automatic = false;
    if (!overlap || audio.paused) {
      fade.stop();
      return { audio, overlap };
    }
    const outgoingHls = owner.hls.current;
    const url = audio.src;
    const release = audioCacheService.retainUrl(url);
    fade.hold(
      audio,
      () => {
        releasePlayerAudio(audio);
        release();
        outgoingHls?.destroy();
      },
      volume,
    );
    owner.hls.current = null;
    const deps = owner.bindings();
    deps.isCrossfadingRef.current = true;
    const incoming = createPlayerAudio();
    incoming.preload = 'auto';
    incoming.autoplay = false;
    deps.audioRef.current = incoming;
    owner.setAudioElement(incoming);
    return { audio: incoming, overlap };
  }

  // Reset the old source only after the engine has invalidated its request.
  function attach(audio: HTMLAudioElement, prepared?: Prepared) {
    owner.hls.current?.destroy();
    owner.hls.current = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (prepared) {
      releasePlayerAudio(audio);
      audio = prepared.audio;
      owner.bindings().audioRef.current = audio;
      owner.hls.current = prepared.hls;
      owner.setAudioElement(audio);
    }
    audioCacheService.setPinnedUrl(
      prepared && audioCacheService.ownsUrl(audio.src) ? audio.src : null,
    );
    return audio;
  }
  function fadeIn(audio: HTMLAudioElement, seconds: number) {
    const deps = owner.bindings();
    deps.isCrossfadingRef.current = seconds > 0;
    if (seconds <= 0) {
      if (!hasAudioStartupFade(audio)) audio.volume = volume();
      return;
    }
    const complete = () => {
      owner.bindings().isCrossfadingRef.current = false;
    };
    if (!fade.start(audio, seconds, volume, complete)) {
      complete();
      deps.fadeIn(Math.min(seconds, 2.5));
    }
  }

  async function startPrepared(prepared: Prepared, overlap: boolean, signal: AbortSignal) {
    const { audio, hls } = prepared;
    const loadId = owner.loadId();
    const { volumeRef, isMutedRef } = owner.bindings();
    applyAudioVolume(audio, volumeRef.current, isMutedRef.current);
    if (overlap) audio.volume = 0;
    else owner.armFade(audio);
    // Pause cancels this play attempt while retaining the source for a later resume.
    const ownsSource = () => !signal.aborted && owner.bindings().audioRef.current === audio;
    const current = () => ownsSource() && loadId === owner.loadId();
    const stopWatch = watchAudioStartup(
      audio,
      current,
      () => owner.failed(true, 0, 'timeout'),
      signal,
    );
    const cleanup = () => {
      stopWatch();
      audio.removeEventListener('playing', cleanup);
      audio.removeEventListener('error', cleanup);
      signal.removeEventListener('abort', cleanup);
      if (owner.pendingStarts.get(audio) === cleanup) owner.pendingStarts.delete(audio);
    };
    owner.pendingStarts.set(audio, cleanup);
    audio.addEventListener('playing', cleanup, { once: true });
    audio.addEventListener('error', cleanup, { once: true });
    signal.addEventListener('abort', cleanup, { once: true });
    hls?.on(Hls.Events.ERROR, (_event, data) => {
      if (data.fatal && ownsSource() && owner.hls.current === hls) owner.failed();
    });
    try {
      await audio.play();
      if (!current()) return;
      owner.started();
      if (overlap) fadeIn(audio, owner.bindings().crossfadeDurationRef.current);
    } catch {
      cleanup();
      if (current()) owner.failed();
    }
  }

  function repeat(audio: HTMLAudioElement, signal: AbortSignal) {
    const loadId = owner.loadId();
    audio.currentTime = 0;
    const seconds = owner.bindings().crossfadeDurationRef.current;
    if (seconds <= 0) owner.armFade(audio);
    const current = () =>
      !signal.aborted && loadId === owner.loadId() && owner.bindings().audioRef.current === audio;
    audio
      .play()
      .then(() => {
        if (!current()) return;
        if (seconds > 0 && volume() > 0) owner.bindings().fadeIn(Math.min(seconds, 2.5));
        else if (!hasAudioStartupFade(audio)) audio.volume = volume();
      })
      .catch((error) => {
        if (current()) cancelAudioStartupFade(audio);
        console.error(error);
      });
  }

  return {
    begin,
    attach,
    startPrepared,
    repeat,
    nearEnd,
    fadeIn,
    stop,
    get automatic() {
      return automatic;
    },
    get active() {
      return fade.active;
    },
    get sourceUrl() {
      return fade.sourceUrl;
    },
    owns: (audio: HTMLAudioElement) => fade.owns(audio),
  };
}
