import { AudioCrossfade } from '../../src/shared/services/audioCrossfade';
import { TrackVolumeNormalization } from '../../src/shared/services/trackVolumeNormalization';
import {
  applyAudioVolume,
  armAudioStartupFade,
  setAudioFadeVolume,
} from '../../src/shared/utils/audioVolume';
import { LoudnessProfiles, normalizationGain } from '../../src/shared/utils/recordingLoudness';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import {
  AudioProvider,
  useAudioState,
  useAudioProgress,
  useAudioControls,
} from '../../src/shared/context/AudioContext';
import { ToastProvider, useToast, type ToastItem } from '../../src/shared/context/ToastContext';
import { platformBridge } from '../../src/shared/bridge/platformBridge';
import type { Track, WaveMood } from '../../src/shared/types';
import type { TastePolicySnapshot } from '../../src/shared/types/tastePolicy';
import { setTasteExcluded } from '../../src/shared/hooks/useTastePolicy';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const assert = (condition: boolean, message: string) => {
  if (!condition) throw Error(message);
};
const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume')!;
const raw = (audio: HTMLAudioElement) => descriptor.get!.call(audio) as number;
export function sineWave(): string {
  const rate = 24000,
    frames = rate * 24,
    buffer = new ArrayBuffer(44 + frames * 2),
    view = new DataView(buffer);
  const text = (at: number, value: string) =>
    [...value].forEach((character, i) => view.setUint8(at + i, character.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + frames * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++)
    view.setInt16(44 + i * 2, Math.round(Math.sin((i / rate) * Math.PI * 880) * 0.1 * 32767), true);
  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

async function verifyWaveTransitions(url: string) {
  const makeTrack = (id: string, title: string): Track => ({
    id: 'sc_' + id,
    title,
    artist: { name: 'Artist ' + id },
    album: { title: '' },
    duration: 24,
    source: 'soundcloud',
    preview: '',
  });
  const tracks = [
    makeTrack('open', 'Paper Lantern'),
    makeTrack('old1', 'Radiant Coast'),
    makeTrack('old2', 'Winter Moon'),
    makeTrack('old3', 'Southern Seas'),
    makeTrack('old4', 'Wildflower Field'),
    makeTrack('old5', 'Copper Canopy'),
    makeTrack('old6', 'Spring Thaw'),
  ];
  const mixed = makeTrack('mixed', 'Alpine Trail');
  const chill = makeTrack('chill', 'Quiet Harbour');
  const stale = makeTrack('stale', 'Summer Run');
  const unavailable = makeTrack('unavailable', 'Broken Sail');
  const other = makeTrack('other', 'Forest Floor');
  const continuation = makeTrack('continuation', 'Evening Rain');
  const starts: string[] = [];
  const resolved: string[] = [];
  const responses = new Map<WaveMood, () => Track[] | Promise<Track[]>>();
  let policy: TastePolicySnapshot = { revision: 0, exclusions: [] };
  const original = { ...platformBridge };
  let latest:
    | (ReturnType<typeof useAudioState> &
        ReturnType<typeof useAudioProgress> &
        ReturnType<typeof useAudioControls>)
    | undefined;
  let toasts: ToastItem[] = [];
  const player = () => latest!;
  const wait = async (predicate: () => boolean, condition: string) => {
    const deadline = performance.now() + 6000;
    while (!predicate()) {
      if (performance.now() > deadline) throw Error('Wave audio fixture timed out: ' + condition);
      await sleep(25);
    }
  };
  const defer = (mood: WaveMood, reply: () => Track[] | Promise<Track[]>) => {
    responses.set(mood, reply);
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const Probe = () => {
    latest = { ...useAudioState(), ...useAudioProgress(), ...useAudioControls() };
    toasts = useToast().toasts;
    return null;
  };
  Object.assign(platformBridge, {
    getTastePolicy: async () => policy,
    getTasteProfile: async () => ({ revision: policy.revision, likes: [], artists: [] }),
    setTasteExcluded: async ({ scope, id, label }: { scope: 'track'; id: string; label: string }) =>
      (policy = { revision: 1, exclusions: [{ scope, id, label }] }),
    getWaveBatch: async (mood: WaveMood) => {
      const reply = responses.get(mood);
      responses.delete(mood);
      return reply ? reply() : [];
    },
    getFullStreamUrl: async (track: Track) => {
      resolved.push(String(track.id));
      return track.id === unavailable.id ? '' : url;
    },
    addListeningHistory: async (record: { track_id: string }) => {
      starts.push(record.track_id);
    },
    recordPlaybackSession: async () => {},
  });
  try {
    const audio = createElement(AudioProvider, { children: createElement(Probe) });
    root.render(createElement(ToastProvider, { children: audio }));
    await wait(() => Boolean(latest), 'player mounted');
    player().setCrossfadeDuration(0);
    player().setRepeatMode('one');
    player().toggleShuffle();
    await wait(() => player().repeatMode === 'one' && player().isShuffle, 'ordinary queue modes');
    defer('default', () => tracks);
    await player().startWave();
    await wait(() => player().isPlaying && starts.length === 1, 'ordinary start is audible');
    assert(player().repeatMode === 'off' && !player().isShuffle, 'Wave left queue modes active');
    const current = player().currentTrack!;
    const currentEntry = current.queueEntryId;
    player().seekPlayback(4);
    await wait(() => player().getPlaybackTime() > 4, 'seek into the opening track');
    player().pausePlayback();
    await wait(() => !player().isPlaying, 'paused');
    const position = player().getPlaybackTime();

    defer('default', () => [mixed]);
    await player().startTrackMix(current);
    await wait(
      () => player().queue[player().queueIndex + 1]?.id === mixed.id,
      'same-track mix continuation',
    );
    await wait(() => resolved.includes(String(mixed.id)), 'old continuation prepared');
    assert(
      player().currentTrack?.queueEntryId === currentEntry,
      'Same-track mix replaced the queue occurrence',
    );
    assert(
      !player().isPlaying &&
        starts.length === 1 &&
        Math.abs(player().getPlaybackTime() - position) < 0.1,
      'Same-track mix restarted or resumed the paused decoder',
    );

    let finishEnergy!: (value: Track[]) => void;
    defer(
      'energy',
      () =>
        new Promise((resolve) => {
          finishEnergy = resolve;
        }),
    );
    const energy = player().changeWaveMood('energy');
    await wait(() => Boolean(finishEnergy), 'energy catalogue requested');
    defer('chill', () => [chill]);
    await player().changeWaveMood('chill');
    finishEnergy([stale]);
    await energy;
    await wait(
      () =>
        player().waveMood === 'chill' && player().queue[player().queueIndex + 1]?.id === chill.id,
      'latest mood ready',
    );
    assert(
      !player().isPlaying &&
        starts.length === 1 &&
        Math.abs(player().getPlaybackTime() - position) < 0.1,
      'Mood change touched the paused decoder',
    );

    defer('energy', () => {
      throw Error('Fixture catalogue failure');
    });
    await player().changeWaveMood('energy');
    await wait(
      () => player().waveMood === 'chill' && toasts.some((toast) => toast.type === 'error'),
      'failed mood restored',
    );
    defer('default', () => [continuation]);
    await player().startTrackMix(unavailable);
    assert(
      player().currentTrack?.queueEntryId === currentEntry &&
        player().queue[player().queueIndex + 1]?.id === chill.id,
      'An unavailable mix seed changed the working queue',
    );

    player().seekPlayback(23.8);
    await player().resumePlayback();
    await wait(
      () => player().currentTrack?.id === chill.id && player().isPlaying && starts.length === 2,
      'automatic transition reached the new mood',
    );
    assert(starts[1] === chill.id, 'Playback used the old prepared continuation');
    defer('default', () => [continuation]);
    await player().startTrackMix(other);
    await wait(
      () => player().currentTrack?.id === other.id && player().isPlaying && starts.length === 3,
      'another mix seed became the playing track',
    );
    assert(
      player().queue[player().queueIndex + 1]?.id === continuation.id,
      'Recommendations did not follow the selected seed',
    );
    player().nextTrack();
    await wait(
      () =>
        player().currentTrack?.id === continuation.id && player().isPlaying && starts.length === 4,
      'manual next reached the seed continuation',
    );
    const blocked = makeTrack('blocked', 'Hidden Lake');
    const fresh = makeTrack('fresh', 'Open Road');
    defer('default', () => [blocked, fresh, makeTrack('station', 'Bright Horizons')]);
    await player().startWave();
    await wait(() => starts.length === 5, 'a new wave is playing');
    const id = player().currentTrack!.id;
    const pendingTrack = player().queue[player().queueIndex + 1];
    player().addToQueue(pendingTrack);
    await wait(
      () => player().queue.some((track) => track.queueEntryRole === 'manual'),
      'track manually added',
    );
    await setTasteExcluded({
      scope: 'track',
      id: String(pendingTrack.id),
      label: pendingTrack.title,
      excluded: true,
    });
    await wait(
      () => player().queue.filter((track) => track.id === pendingTrack.id).length === 1,
      'blocked track removed from automatic queue',
    );
    assert(player().currentTrack!.id === id, 'Changing taste rules interrupted playback');
    assert(
      player().queue.some(
        (track) => track.id === pendingTrack.id && track.queueEntryRole === 'manual',
      ),
      'Changing taste rules removed a manual queue entry',
    );
    return { scenario: 'wave-mix-and-mood-real-decoder', ok: true, starts: starts.length };
  } finally {
    root.unmount();
    host.remove();
    Object.assign(platformBridge, original);
  }
}

export async function runAudioTransitions() {
  const results: Record<string, unknown>[] = [],
    url = sineWave();
  const values = new Map<string, string>([['soso_volume_normalization', 'true']]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  const service = new TrackVolumeNormalization(storage),
    old = new Audio(url),
    next = new Audio(url),
    fresh = new Audio(url);
  const transition = new AudioCrossfade();
  let volume = 0.8;
  try {
    service.remember({ id: 'old' }, 12);
    service.remember({ id: 'next' }, 12);
    service.prepare(old, { id: 'old' });
    service.prepare(next, { id: 'next' });
    old.volume = volume;
    setAudioFadeVolume(next, volume, 0);
    await Promise.all([old.play(), next.play()]);
    // Edge can resolve play() before both media clocks are advancing.
    const startupDeadline = performance.now() + 3000;
    while (old.currentTime < 0.1 || next.currentTime < 0.1) {
      if (performance.now() >= startupDeadline) {
        throw Error(`Decoder startup timed out: old=${old.currentTime}, next=${next.currentTime}`);
      }
      await sleep(25);
    }
    const oldStart = old.currentTime;
    const nextStart = next.currentTime;
    transition.hold(
      old,
      () => service.release(old),
      () => volume,
    );
    assert(
      transition.start(next, 1, () => volume),
      'Transition failed to start',
    );
    await sleep(400);
    const power = raw(old) ** 2 + raw(next) ** 2;
    assert(
      raw(old) < 0.99 && raw(next) < 0.99 && Math.abs(power - 1) < 0.001,
      'Normalized endpoints flattened the fade',
    );
    assert(
      old.currentTime - oldStart > 0.2 && next.currentTime - nextStart > 0.2,
      'Real decoders must advance during the fade',
    );
    results.push({ scenario: 'normalized-real-audio', ok: true, combinedPower: power });
    volume = 0.03;
    applyAudioVolume(next, volume, false);
    await sleep(75);
    const lowPower = raw(old) ** 2 + raw(next) ** 2,
      expected = (volume * normalizationGain(12)) ** 2;
    assert(Math.abs(lowPower - expected) < 0.00001, '3% slider broke the transition');
    next.dispatchEvent(new Event('waiting'));
    const held = raw(old);
    await sleep(350);
    assert(
      Math.abs(raw(old) - held) < 0.00001 && !old.paused,
      'Buffering consumed the outgoing fade',
    );
    next.dispatchEvent(new Event('playing'));
    await sleep(700);
    assert(!transition.active && old.paused && raw(next) > 0, 'Transition did not complete');
    results.push({ scenario: 'low-volume-and-buffering', ok: true, combinedPower: lowPower });
    next.pause();
    service.prepare(fresh, { id: 'fresh' });
    armAudioStartupFade(fresh, 0.03);
    let startupVolume = -1;
    fresh.addEventListener(
      'playing',
      () => {
        startupVolume = raw(fresh);
      },
      { once: true },
    );
    await fresh.play();
    assert(startupVolume === 0, 'The real decoder started above zero volume');
    await sleep(150);
    assert(Math.abs(raw(fresh) - 0.03) < 1e-8, 'The startup ramp did not restore volume');
    results.push({ scenario: 'real-decoder-startup-ramp', ok: true });
    const deadline = performance.now() + 21000;
    while (
      !values.has(LoudnessProfiles.STORAGE_KEY) ||
      !JSON.parse(values.get(LoudnessProfiles.STORAGE_KEY)!).some(
        (row: any) => row[0] === 'soundcloud:fresh',
      )
    ) {
      if (performance.now() > deadline) throw Error('Real capture did not save a profile');
      await sleep(200);
    }
    assert(Math.abs(raw(fresh) - 0.03) < 1e-8, 'First-play gain changed halfway through playback');
    const profile = JSON.parse(values.get(LoudnessProfiles.STORAGE_KEY)!).find(
      (row: any) => row[0] === 'soundcloud:fresh',
    )[1];
    fresh.pause();
    service.prepare(fresh, { id: 'fresh' });
    fresh.volume = 0.03;
    assert(
      Math.abs(raw(fresh) - 0.03 * normalizationGain(profile.db)) < 1e-8,
      'Learned gain was not applied on replay',
    );
    results.push({
      scenario: 'real-capture-and-fixed-replay-gain',
      ok: true,
      gainDb: profile.db,
      profileBytes: values.get(LoudnessProfiles.STORAGE_KEY)!.length,
    });
    results.push(await verifyWaveTransitions(url));
    return { ok: true, results };
  } catch (error) {
    return { ok: false, error: String(error), results };
  } finally {
    transition.stop();
    for (const audio of [old, next, fresh]) {
      audio.pause();
      service.release(audio);
      audio.removeAttribute('src');
      audio.load();
    }
    URL.revokeObjectURL(url);
  }
}
