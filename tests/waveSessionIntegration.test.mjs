import { WaveRequests } from '../src/shared/services/waveRequests.ts';
import { createPersonalWave } from '../src/shared/services/wavePersonal.ts';
import { recordingKey } from '../src/shared/types/musicDomain.ts';
import * as quality from '../src/shared/services/waveQuality.ts';
import * as waveLearning from '../src/shared/services/waveLearning.ts';
import {
  createTasteTrackExclusionMatcher,
  isTasteEligible,
} from '../src/shared/utils/tastePolicy.ts';
import { stripModuleImports } from './helpers/sourceInspection.mjs';
import {
  matchesWaveSource,
  normalizeWaveSource,
  saveWaveSource,
} from '../src/shared/services/waveSource.ts';
import {
  createWavePreferences,
  WAVE_SESSION_IDLE_MS,
} from '../src/shared/services/wavePreferences.ts';
import { acceptWaveReaction, createWaveSessionState } from '../src/shared/services/waveSession.ts';
import { validateWaveContext } from '../src/desktop/main/ipc/waveInput.ts';
import {
  createWaveRefreshPolicy,
  fullWaveRefreshEnabled,
  fullWaveRefreshSlots,
  WAVE_FULL_REFRESH_EXPERIMENT_KEY,
  WAVE_REFRESH_PENDING_LIMIT,
} from '../src/shared/services/waveRefreshPolicy.ts';
import {
  availableQueueIndex,
  isYouTubeItemDisabled,
} from '../src/shared/services/youtubeAvailability.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import * as identity from '../src/shared/utils/waveIdentity.ts';
import * as queue from '../src/shared/utils/waveQueue.ts';
import * as feedback from '../src/shared/utils/waveFeedback.ts';
import { createListeningTracker } from '../src/shared/services/listeningTracker.ts';
import { createWaveMemory } from '../src/shared/services/waveMemory.ts';
import { waveExclusionKey, waveExclusions } from '../src/shared/utils/waveHistoryLimits.ts';
import { createQueueEntry, queueEntryKey } from '../src/shared/utils/queueEntry.ts';
import { beginPlaybackIntent } from '../src/shared/utils/playbackIntent.ts';
import { t as translate } from '../src/shared/i18n/locale.ts';
import { createWaveTasteProfile } from '../src/shared/services/waveTasteProfile.ts';
import { normalizeWaveSeed } from '../src/shared/utils/waveRecommendations.ts';

const song = (id, artist, title = 'Melody', duration = 200) => ({
  id,
  title,
  artist: { name: artist },
  album: { title: '' },
  duration,
  preview: '',
  source: 'soundcloud',
});

test('Source selections made during preflight steer the very first provider batch', async () => {
  const policy = Promise.withResolvers();
  const entry = song('sound', 'Aster', 'Paper Lantern');
  const h = waveHarness([[entry]], [], undefined, Date.now, () => policy.promise);
  const start = h.api.startWave();
  h.api.setWaveSource('youtube');
  h.api.setWaveSource('soundcloud');
  policy.resolve();
  await start;
  await new Promise(setImmediate);
  assert.deepEqual(
    h.calls.map((call) => call[3].source),
    ['soundcloud'],
  );
  assert.deepEqual(
    h.plays.map((track) => track.id),
    [entry.id],
  );
  assert.ok(h.savedSources.includes('soundcloud'));
  assert.ok(!h.savedSources.includes('youtube'));
});

test('An empty same-mode seeded start leaves the next refill free of the attempted seed', async () => {
  const current = song('one', 'Aster', 'Paper Lantern');
  const seed = song('two', 'Birch', 'Overcast');
  const h = waveHarness([[current], [], []]);
  await h.api.startWave();
  await h.api.startWave('default', seed);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.plays.at(-1).id, current.id);
  assert.ok(h.calls[1][3].positiveTracks.some((track) => track.id === seed.id));
  assert.ok(!h.calls[2][1].some((track) => track.id === seed.id));
  assert.ok(!h.calls[2][3].positiveTracks.some((track) => track.id === seed.id));
});

test('A successful seed becomes a refill anchor while a rejected or superseded seed stays temporary', async () => {
  const failed = song('failed', 'Birch', 'Overcast');
  const cancelled = song('cancelled', 'Juniper', 'Foxtrot');
  const accepted = song('accepted', 'Maple', 'Rainy Day');
  const delayed = Promise.withResolvers();
  const h = waveHarness([
    [song('current', 'Aster', 'Opening')],
    () => {
      throw Error('Catalogue error');
    },
    [],
    () => delayed.promise,
    [song('replacement', 'Fir', 'Snowfall')],
    [],
  ]);
  await h.api.startWave();
  await h.api.startWave('default', failed);
  await h.api.fetchMoreWaveTracks();
  assert.ok(!h.calls[2][1].some((track) => track.id === failed.id));
  const previous = h.api.startWave('default', cancelled);
  await new Promise(setImmediate);
  await h.api.startWave('default', accepted);
  delayed.resolve([song('obsolete', 'Pine', 'Cold Night')]);
  await previous;
  await h.api.fetchMoreWaveTracks();
  assert.deepEqual(
    Array.from(h.calls[5][1], (track) => track.id),
    ['accepted'],
  );
  assert.equal(h.plays.at(-1).id, 'replacement');
});

test('Long queues send valid exclusions with the playing and upcoming occurrences first', async () => {
  for (const size of [4095, 4096, 4097, 10000]) {
    const current = song('opening', 'Aster', 'Opening');
    const extra = song('refill', 'Birch', 'Overcast');
    const h = waveHarness(
      [
        [current],
        (...args) => {
          assert.equal(args[2].length, Math.min(size, 4096));
          assert.equal(new Set(args[2].map(String)).size, args[2].length);
          assert.deepEqual(Array.from(args[2].slice(0, 2), String), [
            String(size - 2),
            String(size - 1),
          ]);
          if (size === 10000)
            assert.deepEqual(Array.from(args[2].slice(2, 4)), ['recent-new', 'recent-old']);
          return [extra];
        },
      ],
      [],
      undefined,
      Date.now,
      undefined,
      async (tracks) => tracks,
    );
    await h.api.startWave();
    h.queueRef.current = Array.from({ length: size }, (_, i) => song(i, 'Aster', 'Track ' + i));
    h.queueIndexRef.current = size - 2;
    if (size === 10000) h.api.observeWavePlayback(song('recent-old', 'Dawn', 'Paper Moon'), 20);
    h.api.observeWavePlayback({ ...h.queueRef.current[size - 2], id: String(size - 2) }, 20);
    if (size === 10000) {
      h.api.observeWavePlayback({ ...h.queueRef.current[size - 1], id: 'sc_' + (size - 1) }, 20);
      h.api.observeWavePlayback(song('recent-new', 'Maple', 'Low Tide'), 20);
    }
    await h.api.fetchMoreWaveTracks();
    assert.deepEqual(h.errors, []);
    assert.equal(h.queueRef.current.length, size + 1);
    assert.equal(h.queueRef.current.at(-1).id, extra.id);
  }
});
function waveHarness(
  batches,
  likes = [],
  storage,
  now = Date.now,
  loadPolicy = async () => ({ revision: 0, exclusions: [] }),
  calculate = async (...args) => queue.resequenceWaveQueue(...args),
  exclusions = [],
) {
  const calls = [],
    plays = [],
    logs = [],
    errors = [],
    toasts = [],
    savedSources = [],
    continuations = [],
    cleanups = [];
  const queueRef = { current: [] },
    queueIndexRef = { current: -1 },
    currentTrackRef = { current: null };
  const play = (track, tracks) => {
    queueRef.current = tracks;
    queueIndexRef.current = 0;
    currentTrackRef.current = track;
    plays.push(track);
  };
  const playback = {
    currentTrackRef,
    refreshWaveContinuation: (mood) => continuations.push(mood),
    prepareWaveMix: async (track) => (tracks, activate) => {
      activate();
      play(tracks[0], tracks);
      return true;
    },
  };
  const bridge = {
    getWaveBatch: async (...args) => {
      calls.push(args);
      const reply = batches.shift();
      return typeof reply === 'function' ? reply(...args) : reply || [];
    },
    getTasteProfile: async () => ({ revision: 0, likes, artists: [] }),
    getLikedTracks: async () => likes,
    getFollowedArtists: async () => [],
    getTopScrobbledArtists: async () => [],
  };
  const sandbox = vm.createContext({
    console: { ...console, error: (...args) => errors.push(args) },
    Map,
    Set,
    Object,
    AbortController,
    DOMException,
    resequenceWaveQueueInWorker: calculate,
    disposeWaveWorker: () => {},
    isTasteEligible,
    useTastePolicy: () => ({ revision: 0, exclusions }),
    createTasteTrackExclusionMatcher,
    readTastePolicy: () => ({ revision: 0, exclusions }),
    refreshTastePolicy: loadPolicy,
    isYouTubeItemDisabled,
    availableQueueIndex,
    matchesWaveSource,
    normalizeWaveSource,
    readWaveSource: () => 'all',
    saveWaveSource: (value) => {
      savedSources.push(value);
      saveWaveSource(value);
    },
    recordingKey,
    createQueueEntry,
    queueEntryKey,
    beginPlaybackIntent,
    t: translate,
    ...quality,
    logWaveQuality: (event) => logs.push(event),
    ...waveLearning,
    createWaveLearning: () => waveLearning.createWaveLearning(storage ?? undefined, now),
    window: { addEventListener() {}, removeEventListener() {} },
    setTimeout,
    clearTimeout,
    ...identity,
    ...queue,
    ...feedback,
    normalizeWaveSeed,
    createWaveTasteProfile,
    personalWave: createPersonalWave(storage, now),
    createWaveMemory: () => createWaveMemory(storage || { getItem: () => null, setItem() {} }, now),
    WaveRequests,
    createWaveSessionState,
    acceptWaveReaction,
    waveExclusions,
    waveExclusionKey,
    WAVE_REFRESH_PENDING_LIMIT,
    fullWaveRefreshEnabled: () => fullWaveRefreshEnabled(storage),
    fullWaveRefreshSlots,
    createWaveRefreshPolicy: () => createWaveRefreshPolicy(now),
    createWavePreferences: () =>
      createWavePreferences(storage || { getItem: () => null, setItem() {} }, now),
    useRef: (value) => ({ current: value }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useCallback: (fn) => fn,
    useEffect: (effect) => {
      const cleanup = effect();
      if (cleanup) cleanups.push(cleanup);
    },
    emitToast: (...args) => toasts.push(args),
    PlaybackLogger: {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
    },
    platformBridge: bridge,
  });
  const source = ['useWaveLearning', 'useWaveEngine']
    .map((name) =>
      stripModuleImports(
        readFileSync(new URL('../src/shared/hooks/' + name + '.ts', import.meta.url), 'utf8'),
      ).replace(/\bexport\s+/g, ''),
    )
    .join('\n');
  vm.runInContext(stripTypeScriptTypes(source) + '\nthis.createWave=useWaveEngine;', sandbox);
  const api = sandbox.createWave({
    queueRef,
    queueIndexRef,
    setQueue: (value) => {
      queueRef.current = typeof value === 'function' ? value(queueRef.current) : value;
    },
    setQueueIndex: (value) => {
      queueIndexRef.current = value;
    },
    playTrackRef: { current: play },
    wavePlaybackRef: { current: playback },
    resetWaveQueueModes: () => {},
  });
  return {
    api,
    queueRef,
    queueIndexRef,
    calls,
    plays,
    logs,
    errors,
    toasts,
    savedSources,
    playback,
    continuations,
    unmount: () => cleanups.forEach((cleanup) => cleanup()),
  };
}

test('A mix from the playing recording keeps its occurrence and replaces its automatic continuation', async () => {
  const current = createQueueEntry(song('now', 'Aster', 'Paper Lantern'));
  const alias = { ...current, id: 'yt_now', source: 'youtube' };
  const manual = createQueueEntry({
    ...song('manual', 'Birch', 'Long Night'),
    queueEntryRole: 'manual',
  });
  const recommendation = song('new', 'Fir', 'Snowfall');
  const h = waveHarness([[alias, recommendation], []]);
  h.playback.currentTrackRef.current = current;
  h.queueRef.current = [current, song('old', 'Pine', 'Old Moon'), manual];
  h.queueIndexRef.current = 0;
  await h.api.startTrackMix(current);
  assert.equal(h.plays.length, 0);
  assert.equal(h.queueRef.current[0], current);
  assert.deepEqual(
    Array.from(h.queueRef.current, (track) => track.id),
    ['now', 'new', 'manual'],
  );
  assert.deepEqual(h.continuations, ['default']);
  assert.equal(h.calls[0][3].mixSeedId, current.id);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[1][3].mixSeedId, current.id);
  assert.deepEqual(
    Array.from(h.calls[1][1], (track) => track.id),
    ['now'],
  );
});

test('Switching sources mid-mix keeps the original seed without replaying it', async (t) => {
  const seed = createQueueEntry(song('seed', 'Aster', 'Paper Lantern'));
  const second = song('second', 'Birch', 'After Hours');
  const manual = createQueueEntry({
    ...song('manual', 'Hazel', 'Frost'),
    queueEntryRole: 'manual',
  });
  const h = waveHarness([[second], [song('next', 'Fir', 'Snowfall')], [], []]);
  t.after(h.unmount);
  h.playback.currentTrackRef.current = seed;
  h.queueRef.current = [seed];
  h.queueIndexRef.current = 0;
  await h.api.startTrackMix(seed);
  const playing = h.queueRef.current[1];
  h.playback.currentTrackRef.current = playing;
  h.queueIndexRef.current = 1;
  h.queueRef.current.push(manual);
  h.api.setWaveSource('soundcloud');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.calls[1][3].mixSeedId, seed.id);
  assert.equal(h.calls[1][3].source, 'soundcloud');
  assert.equal(h.plays.length, 0);
  assert.equal(h.queueRef.current[h.queueIndexRef.current], playing);
  assert.ok(h.queueRef.current.includes(manual));
  assert.ok(h.queueRef.current.some((track) => track.id === 'next'));
  h.api.setWaveSource('youtube');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.calls[2][3].mixSeedId, seed.id);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[3][3].source, 'soundcloud');
  assert.equal(h.calls[3][3].mixSeedId, seed.id);
});

test('Disliking the mix seed allows the next refill to continue without it', async (t) => {
  const seed = createQueueEntry(song('now', 'Aster', 'Paper Lantern'));
  const h = waveHarness([[song('new', 'Fir', 'Snowfall')], [song('later', 'Olive', 'Clouds')]]);
  t.after(h.unmount);
  h.playback.currentTrackRef.current = seed;
  h.queueRef.current = [seed];
  h.queueIndexRef.current = 0;
  await h.api.startTrackMix(seed);
  h.playback.isTrackDisliked = (id) => id === seed.id;
  h.api.handleWaveDislike(seed);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[1][3].mixSeedId, undefined);
  assert.ok(!h.calls[1][1].some((track) => track.id === seed.id));
  assert.ok(h.queueRef.current.some((track) => track.id === 'later'));
});

test('A mix makes the different selected track play only after a successful batch and media preparation', async () => {
  const current = song('opening', 'Aster', 'Opening');
  const seed = song('seed', 'Birch', 'River Boat');
  const recommendation = song('new', 'Fir', 'Snowfall');
  const obsolete = Promise.withResolvers();
  const h = waveHarness([
    [current],
    [],
    [recommendation],
    () => obsolete.promise,
    [recommendation],
  ]);
  await h.api.startWave();
  const working = h.queueRef.current;
  const prepare = h.playback.prepareWaveMix;
  h.playback.prepareWaveMix = async () => null;
  await h.api.startTrackMix(seed);
  await h.api.startTrackMix(seed);
  assert.equal(h.queueRef.current, working);
  assert.equal(h.plays.length, 1);
  assert.equal(
    h.toasts.filter((toast) => toast[0] === 'Не удалось загрузить микс по треку.').length,
    2,
  );
  h.playback.prepareWaveMix = prepare;
  const pending = h.api.startTrackMix(song('obsolete', 'Pine', 'Old Moon'));
  await new Promise(setImmediate);
  await h.api.startTrackMix(seed);
  obsolete.resolve([recommendation]);
  await pending;
  assert.deepEqual(
    h.plays.map((track) => track.id),
    ['opening', 'seed'],
  );
  assert.deepEqual(
    Array.from(h.queueRef.current, (track) => track.id),
    ['seed', 'new'],
  );
});

test('A taste-excluded track does not start a generic wave in place of a mix', async () => {
  const seed = song('private', 'Aster', 'Paper Lantern');
  const next = song('public', 'Birch', 'Winter Rain');
  const h = waveHarness([[next], []], [], undefined, Date.now, undefined, undefined, [
    { scope: 'track', id: seed.id },
  ]);
  await h.api.startTrackMix(seed);
  assert.equal(h.plays.length, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.toasts[0][0], 'Этот трек исключён из рекомендаций.');
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls.length, 0);
});

test('A refill still passes IPC validation after many distinct artist reactions', async () => {
  const h = waveHarness([[song('initial', 'Fir', 'Firm Ground')], []]);
  await h.api.startWave();
  for (let i = 0; i < 120; i++) {
    h.api.handleWaveLike(song(`liked-${i}`, `Artist ${i}`, `Title ${i}`));
  }
  await h.api.fetchMoreWaveTracks();
  const context = h.calls[1][3];
  assert.doesNotThrow(() => validateWaveContext(context));
  assert.equal(Object.keys(context.artistFeedback).length, 100);
  assert.equal(context.artistFeedback['artist 0'], undefined);
  assert.equal(context.artistFeedback['artist 119'], 1);
});

test('Mood changes keep live playback and manual entries while applying only the latest mode', async () => {
  const current = song('opening', 'Aster', 'Opening');
  const oldNext = song('old-next', 'Cedar', 'Old Moon');
  const manual = createQueueEntry({
    ...song('manual', 'Birch', 'Long Night'),
    queueEntryRole: 'manual',
  });
  const fresh = song('new', 'Fir', 'Snowfall');
  const stale = Promise.withResolvers();
  const chill = Promise.withResolvers();
  const h = waveHarness([[current, oldNext], () => stale.promise, () => chill.promise, [], []]);
  await h.api.startWave();
  const oldUpcoming = h.queueRef.current[1];
  h.queueRef.current = [...h.queueRef.current, manual];
  const energy = h.api.changeWaveMood('energy');
  await new Promise(setImmediate);
  const calmer = h.api.changeWaveMood('chill');
  await new Promise(setImmediate);
  assert.equal(h.calls[1][4].aborted, true);
  assert.equal(h.api.waveMoodRef.current, 'default');
  // The old continuation remains available while Chill is being calculated.
  h.playback.currentTrackRef.current = oldUpcoming;
  h.queueIndexRef.current = 1;
  chill.resolve([oldUpcoming, fresh]);
  await calmer;
  stale.resolve([song('stale', 'Pine', 'Old Forest')]);
  await energy;
  assert.equal(h.api.waveMoodRef.current, 'chill');
  assert.equal(h.queueRef.current[1], oldUpcoming);
  assert.deepEqual(
    Array.from(h.queueRef.current.slice(2), (track) => track.id),
    ['manual', 'new'],
  );
  assert.equal(h.plays.length, 1);
  h.api.recordWavePlayback(oldUpcoming, 195, 200, 'ended', 'default');
  await h.api.fetchMoreWaveTracks();
  assert.ok(!h.calls[3][3].positiveTracks.some((track) => track.id === oldUpcoming.id));
  await h.api.changeWaveMood('energy');
  assert.equal(h.api.waveMoodRef.current, 'chill');
  assert.equal(h.playback.currentTrackRef.current, oldUpcoming);
  assert.equal(h.continuations.length, 1);
});

test('Next with no old tail waits for the latest mood even if the old provider ignores cancellation', async () => {
  const obsolete = Promise.withResolvers();
  const latest = Promise.withResolvers();
  const h = waveHarness([
    [song('opening', 'Aster', 'Paper Lantern')],
    () => obsolete.promise,
    () => latest.promise,
  ]);
  await h.api.startWave();
  const replaced = h.api.changeWaveMood('energy');
  await new Promise(setImmediate);
  let advanced = false;
  const next = h.api.fetchMoreWaveTracks().then(() => {
    advanced = true;
  });
  const active = h.api.changeWaveMood('chill');
  await new Promise(setImmediate);
  assert.equal(advanced, false);
  latest.resolve([song('fresh', 'Fir', 'Blue Night')]);
  await active;
  await next;
  assert.equal(h.queueRef.current[1].id, 'fresh');
  obsolete.resolve([song('unwanted', 'Cedar', 'Old Castle')]);
  await replaced;
  assert.equal(h.queueRef.current[1].id, 'fresh');
  assert.equal(h.calls.length, 3);
});

test('Hide filters a credited participant from late and later batches, keeping B and manual A', async () => {
  const duet = song('duet', 'Aster feat. Birch', 'Paper Lantern');
  const autoA = song('auto-a', 'Aster', 'Blue Night');
  const soloB = song('solo-b', 'Birch', 'Golden Hour');
  const manualA = createQueueEntry({
    ...song('manual-a', 'Aster', 'Pavement'),
    queueEntryRole: 'manual',
  });
  const pending = Promise.withResolvers();
  const h = waveHarness([
    [autoA],
    () => pending.promise,
    [song('fresh-a', 'Aster', 'North Light'), song('fresh-b', 'Birch', 'Autumn Rain')],
    [song('return-a', 'Aster', 'Mountain Lake')],
    [song('new-session', 'Aster', 'Clear Sky')],
  ]);
  await h.api.startWave();
  const current = h.queueRef.current[0];
  // Stage a pending duet explicitly so the test is independent of the opening rank.
  h.queueRef.current = [
    ...h.queueRef.current,
    createQueueEntry({ ...duet, queueEntryRole: 'wave' }),
    manualA,
  ];
  const refill = h.api.fetchMoreWaveTracks();
  h.api.hideWaveArtist('Aster');
  pending.resolve([song('late-a', 'Aster', 'Coming Home'), soloB]);
  await refill;
  assert.equal(h.queueRef.current[0], current);
  assert.deepEqual(
    Array.from(h.queueRef.current, (track) => track.id),
    ['auto-a', 'manual-a', 'solo-b'],
  );
  await h.api.changeWaveMood('chill');
  assert.deepEqual(Array.from(h.calls[2][3].hiddenArtistKeys), ['aster']);
  assert.deepEqual(
    Array.from(h.queueRef.current.slice(1), (track) => track.id),
    ['manual-a', 'fresh-b'],
  );
  h.toasts.find((toast) => toast[3])[3].run();
  await new Promise(setImmediate);
  assert.ok(h.queueRef.current.some((track) => track.id === 'return-a'));
  h.api.hideWaveArtist('Aster');
  h.api.stopWave();
  await h.api.startWave();
  assert.equal(h.calls.at(-1)[3].hiddenArtistKeys.length, 0);
});

test('Hidden artists survive a short pause and expire after the existing idle interval', async () => {
  let now = 1000000;
  const h = waveHarness(
    [[song('current', 'Aster', 'Paper Lantern')], [], [], [song('fresh', 'Aster', 'Blue Night')]],
    [],
    undefined,
    () => now,
  );
  await h.api.startWave();
  h.api.hideWaveArtist('Aster');
  await h.api.fetchMoreWaveTracks();
  now += WAVE_SESSION_IDLE_MS - 1;
  await h.api.fetchMoreWaveTracks();
  assert.deepEqual(Array.from(h.calls.at(-1)[3].hiddenArtistKeys), ['aster']);
  now += WAVE_SESSION_IDLE_MS;
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls.at(-1)[3].hiddenArtistKeys.length, 0);
  assert.equal(h.queueRef.current.at(-1).id, 'fresh');
});

test('A worker that already ranked a refill cannot restore a newly hidden artist', async () => {
  const ready = Promise.withResolvers();
  const ranked = Promise.withResolvers();
  const pendingA = song('late-a', 'Aster', 'Copper Lake');
  const pendingB = song('late-b', 'Birch', 'Cold Spring');
  const h = waveHarness(
    [[song('current', 'Cobalt', 'Paper Lantern')], [pendingA, pendingB]],
    [],
    undefined,
    Date.now,
    undefined,
    async (...args) => {
      const result = queue.resequenceWaveQueue(...args);
      if (result.some((track) => track.id === pendingA.id)) {
        ready.resolve();
        await ranked.promise;
      }
      return result;
    },
  );
  await h.api.startWave();
  const request = h.api.fetchMoreWaveTracks();
  await ready.promise;
  h.api.hideWaveArtist('Aster');
  ranked.resolve();
  await request;
  assert.deepEqual(
    Array.from(h.queueRef.current, (track) => track.id),
    ['current', 'late-b'],
  );
});

const trialStorage = () => ({
  getItem: (key) => (key === WAVE_FULL_REFRESH_EXPERIMENT_KEY ? '1' : null),
  setItem() {},
});

function trialQueue(pending, h) {
  const current = h.queueRef.current[0];
  const tail = Array.from({ length: pending }, (_, i) =>
    createQueueEntry({
      ...song('old-' + i, 'Old artist ' + i, 'Old song ' + i),
      queueEntryRole: i === 1 || i === 4 ? 'manual' : i === 2 ? undefined : 'wave',
    }),
  );
  // A manually inserted recommendation can still carry its old quality metadata.
  tail[1].waveRecommendation = current.waveRecommendation;
  return [current, ...tail];
}

function triggerEarlyRefresh(h, prefix = '') {
  for (let i = 0; i < 3; i++)
    h.api.recordWavePlayback(song(prefix + 'skip-' + i, 'Skip artist'), 5, 200, 'skip');
}

test('Control appends at 49 and waits at 50+, while the trial replaces only three automatic slots', async () => {
  const candidates = [0, 1, 2, 3].map((i) =>
    song('fresh-' + i, 'New artist ' + i, 'Fresh song ' + i),
  );
  for (const pending of [49, 50, 55]) {
    for (const trial of [false, true]) {
      const h = waveHarness(
        [[song('current', 'Aster', 'Opening')], candidates],
        [],
        trial ? trialStorage() : undefined,
        Date.now,
        undefined,
        async (tracks) => tracks,
      );
      await h.api.startWave();
      const before = trialQueue(pending, h);
      h.queueRef.current = before;
      triggerEarlyRefresh(h);
      await new Promise(setImmediate);
      triggerEarlyRefresh(h, 'cooldown-');
      await new Promise(setImmediate);
      assert.equal(h.calls.length - 1, pending === 49 || trial ? 1 : 0);
      const after = h.queueRef.current;
      assert.equal(after.length, pending === 49 ? 51 : before.length);
      assert.deepEqual(Array.from(after.slice(0, 4)), before.slice(0, 4));
      assert.equal(after[5], before[5]);
      assert.equal(
        after.filter((track) => String(track.id).startsWith('fresh-')).length,
        pending === 49 ? 1 : trial ? 3 : 0,
      );
      assert.deepEqual(
        Array.from(after.filter((track) => track.queueEntryRole === 'manual')),
        before.filter((track) => track.queueEntryRole === 'manual'),
      );
    }
  }
});

test('A trial response cannot replace a newly announced entry and a failed batch leaves the tail in place', async () => {
  const late = Promise.withResolvers();
  const fresh = song('fresh', 'Birch', 'Autumn Rain');
  let stamp = 100000;
  const h = waveHarness(
    [
      [song('current', 'Aster', 'Opening')],
      () => late.promise,
      () => {
        throw Error('Offline');
      },
    ],
    [],
    trialStorage(),
    () => stamp,
    undefined,
    async (tracks) => tracks,
  );
  await h.api.startWave();
  h.queueRef.current = trialQueue(55, h);
  triggerEarlyRefresh(h);
  await new Promise(setImmediate);
  h.queueIndexRef.current = 3;
  const announced = h.queueRef.current[4];
  late.resolve([fresh]);
  await new Promise(setImmediate);
  assert.equal(h.queueRef.current[4], announced);
  assert.equal(h.queueRef.current[6].id, fresh.id);
  const order = Array.from(h.queueRef.current);
  stamp += 60000;
  triggerEarlyRefresh(h, 'later-');
  await new Promise(setImmediate);
  assert.deepEqual(Array.from(h.queueRef.current), order);
  assert.equal(h.calls.length, 3);
});

test('Station starts, refills and Daily ignore the retired preview balance setting', async (t) => {
  const store = new Map([['soso:wave-balance:v1', 'fresh']]);
  const h = waveHarness(
    [[song('start', 'Pine', 'Morning')], []],
    [],
    {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value),
    },
    () => 1000,
  );
  t.after(h.unmount);
  await h.api.startWave();
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[0][3].novelty, 'balanced');
  assert.equal(h.calls[1][3].novelty, 'balanced');
  assert.equal(h.api.waveSearchOptions('default', 'all').novelty, 'balanced');
});

test('Wave modes use their own targets and retain learning for Daily despite an obsolete preference', async (t) => {
  const settings = new Map([['soso:wave-novelty:v1', 'familiar']]);
  const songs = ['a', 'b', 'c', 'd'].map((id) => song(id, 'Artist ' + id, 'Song ' + id));
  const h = waveHarness(
    [songs],
    [],
    {
      getItem: (key) => settings.get(key) ?? null,
      setItem: (key, value) => settings.set(key, value),
    },
    () => 1000,
  );
  t.after(h.unmount);
  await h.api.startWave();
  assert.equal(h.calls[0][3].novelty, 'balanced');
  assert.equal(h.api.waveSearchOptions('discover', 'all').novelty, 'balanced');
  assert.ok(!('setWaveNovelty' in h.api));
  h.api.stopWave();
  for (let i = 0; i < 5; i++) {
    const [daily] = quality.attributeWaveBatch(
      [{ ...songs[i % songs.length], waveProvenance: [{ method: 'similar' }] }],
      'default',
      [],
      () => {},
      undefined,
      { source: 'all', revision: 0, surface: 'daily' },
    );
    const end = new quality.WaveQualityEpisode(daily, 'daily-' + i, (event) =>
      h.api.observeWaveQuality(daily, event),
    );
    end.started();
    end.finish(180, 200, 'ended');
    h.api.handleWaveLike(daily);
  }
  assert.equal(h.api.waveSearchOptions('default', 'all').methodScores.similar, 5 / 11);
  assert.equal(h.plays.length, 1);
});

test('Wave start keeps a different artist song sharing the seed title and suppresses only the seed family', async () => {
  const seed = song('seed', 'Artist A', 'Home');
  const h = waveHarness([
    [song('same', 'Artist A', 'Home (Slowed)'), song('other', 'Artist B', 'Home')],
  ]);
  await h.api.startWave('default', seed);
  assert.equal(h.plays[0].id, 'other');
});

test('Wave refill keeps title homonyms from new artists instead of treating them as reuploads', async () => {
  const h = waveHarness([
    [song('current', 'Artist A', 'Stay')],
    [song('copy', 'Artist A', 'Stay (Official Audio)'), song('other', 'Artist B', 'Stay')],
  ]);
  await h.api.startWave();
  await h.api.fetchMoreWaveTracks();
  assert.deepEqual(
    Array.from(h.queueRef.current, (t) => t.id),
    ['current', 'other'],
  );
});

test('A delayed Wave refill respects a new dislike and a later undo', async (t) => {
  const current = song('current', 'Cobalt', 'Quiet Coast');
  const blocked = song('blocked', 'Silver', 'Red Moon');
  const alias = {
    ...blocked,
    id: 'yt_alias',
    title: 'Red Moon (Official Audio)',
    source: 'youtube',
  };
  const fresh = song('fresh', 'Ochre', 'Southern Sky');
  const delay = Promise.withResolvers();
  const h = waveHarness([[current], () => delay.promise, [blocked]]);
  t.after(h.unmount);
  await h.api.startWave();
  const refill = h.api.fetchMoreWaveTracks();
  h.api.handleWaveDislike(blocked);
  delay.resolve([blocked, alias, fresh]);
  await refill;
  assert.deepEqual(
    Array.from(h.queueRef.current, ({ id }) => id),
    [current.id, fresh.id],
  );
  h.api.handleWaveUndislike(blocked.id);
  await h.api.fetchMoreWaveTracks();
  assert.ok(h.queueRef.current.some(({ id }) => id === blocked.id));
});

test('A dislike during opening worker ranking removes aliases before the first track plays', async (t) => {
  const blocked = song('blocked', 'Silver', 'Red Moon');
  const alias = { ...blocked, id: 'yt_alias', source: 'youtube' };
  const fresh = song('fresh', 'Ochre', 'Southern Sky');
  const ranking = Promise.withResolvers();
  const started = Promise.withResolvers();
  const h = waveHarness([[alias, fresh]], [], undefined, Date.now, undefined, (candidates) => {
    started.resolve(candidates);
    return ranking.promise;
  });
  t.after(h.unmount);
  const opening = h.api.startWave();
  const candidates = await started.promise;
  h.api.handleWaveDislike(blocked);
  ranking.resolve(candidates);
  await opening;
  assert.deepEqual(
    Array.from(h.queueRef.current, ({ id }) => id),
    [fresh.id],
  );
  assert.equal(h.plays[0].id, fresh.id);
});

test('A dislike followed by automatic next neither double-penalizes nor restores the track as a positive anchor', async () => {
  const current = song('disliked', 'Artist A', 'Red moon');
  const h = waveHarness([[current, song('pending', 'Artist B', 'Blue sky')], []]);
  await h.api.startWave('default', current);
  // start excludes the seed; play it as the real current track for this interaction.
  h.queueRef.current = [current, song('pending', 'Artist B', 'Blue sky')];
  h.queueIndexRef.current = 0;
  h.api.handleWaveDislike(current);
  h.api.recordWavePlayback(current, 190, 200);
  await h.api.fetchMoreWaveTracks();
  const request = h.calls[1];
  assert.ok(!request[1].some((t) => t.id === current.id));
  assert.equal(request[3].artistFeedback['artist a'], -0.75);
  assert.equal(request[3].recentTracks.filter((t) => t.id === current.id).length, 1);
});

test('A dislike in another mood removes previous positive examples when returning to the station', async (t) => {
  const original = song('original', 'First Artist', 'One Song');
  const h = waveHarness([
    [original],
    [song('new', 'Other Artist', 'Two')],
    [song('last', 'Final Artist', 'Three')],
  ]);
  t.after(h.unmount);
  await h.api.startWave('default');
  h.api.recordWavePlayback(original, 185, 200);
  await h.api.startWave('discover');
  h.api.handleWaveDislike(original);
  await h.api.startWave('default');
  assert.equal(
    h.calls[2][3].positiveTracks.some((track) => track.id === original.id),
    false,
  );
  assert.equal(
    h.calls[2][1].some((track) => track.id === original.id),
    false,
  );
});

test('Refill preserves durable familiarity, records real listening, and counts an ended/next observation once', async () => {
  const current = song('current', 'Artist A', 'First');
  const h = waveHarness(
    [
      [current],
      [song('stranger', 'Stranger', 'Unknown'), song('known', 'Longtime favorite', 'Familiar')],
    ],
    [{ deezer_id: 'liked', artist: 'Longtime favorite' }],
  );
  await h.api.startWave();
  h.api.recordWavePlayback(current, 185, 200);
  h.api.recordWavePlayback(current, 185, 200);
  await h.api.fetchMoreWaveTracks();
  const context = h.calls[1][3];
  assert.equal(context.recentTracks.length, 1);
  assert.equal(context.artistFeedback['artist a'], 0.2);
  assert.ok(h.calls[1][1].some((t) => t.id === 'current'));
  assert.equal(h.queueRef.current[1].id, 'known');
});

test('Switching mode retains listening history but restores only that mode temporary reactions', async () => {
  const current = song('current', 'Artist A', 'First');
  const h = waveHarness([[current], [song('new', 'Artist B', 'Second')]]);
  await h.api.startWave('default');
  h.api.recordWavePlayback(current, 5, 200);
  await h.api.startWave('discover');
  assert.equal(h.calls[1][0], 'discover');
  assert.equal(h.calls[1][3].recentTracks[0].id, 'current');
  assert.equal(h.calls[1][3].artistFeedback['artist a'], undefined);
  assert.equal(h.calls[1][3].skippedTracks.length, 0);
  assert.equal(h.calls[1][3].discoveryAdjustment, 0);
  await h.api.startWave('default');
  assert.equal(h.calls[2][3].artistFeedback['artist a'], -0.6);
  assert.equal(h.calls[2][3].skippedTracks[0].id, current.id);
});

function listeningHarness(overrides = {}) {
  let now = 0;
  const writes = [];
  const tracker = createListeningTracker(
    {
      enabled: () => true,
      playbackFailed: () => false,
      waveMood: () => undefined,
      observeWavePlayback() {},
      recordWavePlayback() {},
      persist: async (checkpoint) => {
        writes.push(checkpoint);
      },
      ...overrides,
    },
    () => now,
  );
  const audio = { currentTime: 0, duration: 200, playbackRate: 1, paused: false, seeking: false };
  return {
    tracker,
    writes,
    audio,
    sample(position, seeking = false) {
      now += 1000;
      audio.currentTime = position;
      audio.seeking = seeking;
      tracker.samplePlayback(audio);
    },
  };
}

test('Persistent taste records manual skips but keeps media-error transitions neutral', () => {
  for (const [failed, reason, expectedSkip] of [
    [true, 'skip', false],
    [false, 'skip', true],
    [false, 'interrupted', false],
    [false, undefined, false],
  ]) {
    const { tracker, sample, writes, audio } = listeningHarness({ playbackFailed: () => failed });
    tracker.startPlaybackSession(song('one', 'Artist', 'A'));
    for (let second = 1; second <= 7; second++) sample(second);
    tracker.finishPlaybackSession(audio, false, reason);
    tracker.finishPlaybackSession(audio, false, reason);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].skipped, expectedSkip);
  }
});

test('Five Flow restarts rotate all 25 opening slots even with identical provider results', async (t) => {
  t.mock.method(Math, 'random', () => 0.5);
  const rows = new Map();
  const storage = {
    getItem: (key) => rows.get(key),
    setItem: (key, value) => rows.set(key, value),
  };
  const songs = Array.from({ length: 25 }, (_, i) => song('s' + i, 'Artist ' + i, 'Melody ' + i));
  const opened = new Set();
  for (let visit = 0; visit < 5; visit++) {
    const h = waveHarness([songs], [], storage, () => 100000 + visit * 3600000);
    await h.api.startWave();
    assert.deepEqual(h.errors, []);
    assert.equal(h.queueRef.current.length, 25);
    for (const track of h.queueRef.current.slice(0, 5)) {
      assert.ok(!opened.has(track.id), 'Repeated opener ' + track.id + ' in visit ' + visit);
      opened.add(track.id);
    }
    h.unmount();
  }
  assert.equal(opened.size, 25);
});

test('Switching modes remembers opening song families and leaves small pools playable', async (t) => {
  t.mock.method(Math, 'random', () => 0);
  const rows = new Map();
  const storage = {
    getItem: (key) => rows.get(key),
    setItem: (key, value) => rows.set(key, value),
  };
  const songA = song('a', 'Aster', 'Ocean lights');
  const upload = song('another', 'Aster', 'Ocean lights (Official Audio)');
  const songB = song('b', 'Lilac', 'Cold rain');
  for (const [mood, tracks, expected] of [
    ['default', [songA], 'a'],
    ['discover', [upload, songB], 'b'],
    ['chill', [upload, songB], 'another'],
    ['mix', [upload], 'another'],
  ]) {
    const h = waveHarness([tracks], [], storage, () => 100000);
    await h.api.startWave(mood);
    assert.equal(h.plays[0]?.id, expected);
    assert.equal(h.queueRef.current.length, tracks.length);
    h.unmount();
  }
});

test('Wave restart excludes heard songs but retains discarded proposals only as a soft hint', async () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
  };
  const heard = song('heard', 'Heard singer', 'Heard tune'),
    unheard = song('unheard', 'Unheard singer', 'Unheard tune');
  const first = waveHarness([[heard, unheard]], [], storage);
  await first.api.startWave();
  first.api.observeWavePlayback(heard, 5);
  const second = waveHarness([[unheard]], [], storage);
  await second.api.startWave();
  assert.ok(second.calls[0][2].includes('heard'));
  assert.ok(!second.calls[0][2].includes('unheard'));
  assert.equal(second.calls[0][3].recentTracks[0].id, 'heard');
  assert.ok(second.calls[0][3].offeredTracks.some((track) => track.id === 'unheard'));
  assert.equal(second.plays[0].id, 'unheard');
});
test('Observing an ongoing song stores history without interpreting it as a skip or a positive reaction', async () => {
  const current = song('ongoing', 'Observed singer', 'Ongoing tune');
  const h = waveHarness([[current], []]);
  await h.api.startWave();
  h.api.observeWavePlayback(current, 6);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[1][3].recentTracks[0].id, 'ongoing');
  assert.equal(h.calls[1][3].artistFeedback['observed singer'], undefined);
  assert.equal(h.calls[1][1].length, 0);
});
test('Opening wave, failed starts and liking a queued song never pretend it was heard', async () => {
  const queued = song('queued', 'Queued singer', 'Queued tune');
  const h = waveHarness([[queued], []]);
  await h.api.startWave();
  h.api.handleWaveLike(queued);
  h.api.observeWavePlayback(queued, 0);
  h.api.recordWavePlayback(queued, 0, 200);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[1][3].recentTracks.length, 0);
});

test('The real audio sampler observes measured progress and never counts seeking as heard time', () => {
  const memory = createWaveMemory({ getItem: () => null, setItem() {} });
  const { tracker, sample, writes } = listeningHarness({
    observeWavePlayback: (track, seconds) => memory.recordPlayback(track, seconds),
  });
  tracker.startPlaybackSession(song('sample', 'Sampler singer', 'Sampler tune'));
  sample(80, true);
  assert.equal(memory.playedTracks().length, 0);
  sample(81);
  assert.equal(memory.playedTracks().length, 1);
  sample(82);
  assert.equal(memory.playedTracks()[0].id, 'sample');
  tracker.savePlaybackSession(true);
  assert.equal(writes[0].playedSeconds, 2);
});

for (const mood of ['default', 'energy', 'chill', 'discover', 'mix', 'favorites']) {
  test(
    mood + ': restart remembers the beginning of a long previous wave, including its covers',
    async () => {
      const values = new Map();
      const storage = {
        getItem: (key) => values.get(key) || null,
        setItem: (key, value) => values.set(key, value),
      };
      const memory = createWaveMemory(storage);
      const original = song('original', 'Nirvana', 'Smells Like Teen Spirit', 301);
      memory.recordPlayback(original, 30);
      for (let i = 0; i < 100; i++)
        memory.recordPlayback(song('heard' + i, 'Musician ' + i, 'Past tune ' + i), 30);
      const copy = song('cover', 'Neo Acoustix', "Smells Like Teen's Spirit", 234);
      const fresh = song('fresh', 'New singer', 'Unheard melody');
      const h = waveHarness([[copy, fresh]], [], storage);
      await h.api.startWave(mood);
      assert.ok(
        h.calls[0][2].includes('original'),
        'Provider exclusions retain the start of the previous wave',
      );
      assert.ok(
        h.calls[0][3].recentTracks.some((t) => t.id === 'original'),
        'Song-family history also crosses the platform bridge',
      );
      assert.deepEqual(
        Array.from(h.queueRef.current, (t) => t.id),
        ['fresh'],
      );
    },
  );
}

function deferredBatch() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test('Restarted wave starts its own refill and old completion cannot clear the new owner flag or append tracks', async () => {
  const old = deferredBatch(),
    fresh = deferredBatch();
  const h = waveHarness([
    [song('old-current', 'Old singer', 'Old current')],
    () => old.promise,
    [song('new-current', 'New singer', 'New current')],
    () => fresh.promise,
  ]);
  await h.api.startWave('default');
  const oldRequest = h.api.fetchMoreWaveTracks();
  assert.equal(h.api.isFetchingMoreWaveRef.current, true);
  await h.api.startWave('energy');
  assert.equal(h.api.isFetchingMoreWaveRef.current, false);
  const newRequest = h.api.fetchMoreWaveTracks();
  assert.equal(h.calls.length, 4, 'New wave does not reuse the old refill promise');
  assert.equal(h.calls[3][0], 'energy');
  old.resolve([song('old-refill', 'Stale singer', 'Stale melody')]);
  await oldRequest;
  assert.equal(
    h.api.isFetchingMoreWaveRef.current,
    true,
    'Only the new refill can clear its loading state',
  );
  assert.deepEqual(
    Array.from(h.queueRef.current, (t) => t.id),
    ['new-current'],
  );
  fresh.resolve([song('new-refill', 'Fresh singer', 'Fresh melody')]);
  await newRequest;
  assert.equal(h.api.isFetchingMoreWaveRef.current, false);
  assert.deepEqual(
    Array.from(h.queueRef.current, (t) => t.id),
    ['new-current', 'new-refill'],
  );
});

test('Stopping a wave detaches its refill; a restart shares only the new generation refill', async () => {
  const old = deferredBatch(),
    fresh = deferredBatch();
  const h = waveHarness([
    [song('old-current', 'Old singer', 'Old current')],
    () => old.promise,
    [song('new-current', 'New singer', 'New current')],
    () => fresh.promise,
  ]);
  await h.api.startWave();
  const oldRequest = h.api.fetchMoreWaveTracks();
  h.api.stopWave();
  assert.equal(h.api.isFetchingMoreWaveRef.current, false);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls.length, 2, 'Stopped waves make no refill calls');
  await h.api.startWave('discover');
  const first = h.api.fetchMoreWaveTracks();
  const shared = h.api.fetchMoreWaveTracks();
  assert.equal(
    h.calls.length,
    4,
    'Current generation still deduplicates end-of-queue and background requests',
  );
  old.reject(new Error('Old connection failed'));
  await oldRequest;
  assert.equal(h.api.isFetchingMoreWaveRef.current, true);
  fresh.resolve([song('new-refill', 'Fresh singer', 'New music')]);
  await Promise.all([first, shared]);
  assert.equal(h.api.isFetchingMoreWaveRef.current, false);
  assert.ok(!h.queueRef.current.some((t) => t.id === 'old-current'));
});

test('Rejected policy preflight releases a superseded start and allows later startup and refill', async () => {
  const old = deferredBatch();
  let policyReads = 0,
    oldSignal;
  const h = waveHarness(
    [
      (...args) => {
        oldSignal = args[4];
        return old.promise;
      },
      [song('fresh', 'New Artist', 'Fresh music')],
      [],
    ],
    [],
    undefined,
    Date.now,
    async () => {
      if (++policyReads === 2) throw Error('Policy unavailable');
      return { revision: 0, exclusions: [] };
    },
  );
  const previous = h.api.startWave();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.api.isWaveStartingRef.current, true);
  await h.api.startWave('energy');
  assert.equal(oldSignal.aborted, true);
  assert.equal(h.api.isWaveStartingRef.current, false);
  assert.equal(h.api.isFetchingMoreWaveRef.current, false);
  assert.equal(h.api.isWaveActiveRef.current, false);
  old.resolve([song('stale', 'Old Artist')]);
  await previous;
  await h.api.startWave('chill');
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.plays.length, 1);
  assert.equal(h.plays[0].id, 'fresh');
  assert.equal(h.calls.length, 3);
  assert.equal(h.api.isFetchingMoreWaveRef.current, false);
});

test('Rejected policy preflight detaches an active refill without stopping the playing wave', async () => {
  const old = deferredBatch();
  let policyReads = 0,
    refillSignal;
  const h = waveHarness(
    [
      [song('current', 'Artist')],
      (...args) => {
        refillSignal = args[4];
        return old.promise;
      },
      [song('fresh', 'Other Artist', 'Fresh music')],
    ],
    [],
    undefined,
    Date.now,
    async () => {
      if (++policyReads === 2) throw Error('Policy unavailable');
      return { revision: 0, exclusions: [] };
    },
  );
  await h.api.startWave();
  const pending = h.api.fetchMoreWaveTracks();
  await h.api.startWave('energy');
  assert.equal(refillSignal.aborted, true);
  assert.equal(h.api.isWaveActiveRef.current, true);
  assert.equal(h.api.isFetchingMoreWaveRef.current, false);
  old.resolve([song('stale', 'Old Artist')]);
  await pending;
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls.length, 3);
  assert.ok(h.queueRef.current.some((track) => track.id === 'fresh'));
  assert.equal(h.api.isFetchingMoreWaveRef.current, false);
});

test('Stopping or unmounting during policy preflight cannot start obsolete music', async () => {
  for (const action of ['stop', 'unmount']) {
    let resolvePolicy;
    const policy = new Promise((resolve) => {
      resolvePolicy = resolve;
    });
    const h = waveHarness([[song('obsolete', 'Artist')]], [], undefined, Date.now, () => policy);
    const pending = h.api.startWave();
    if (action === 'stop') h.api.stopWave();
    else h.unmount();
    resolvePolicy({ revision: 0, exclusions: [] });
    await pending;
    assert.equal(h.calls.length, 0);
    assert.equal(h.plays.length, 0);
  }
});

test('Wave restart, stop and unmount abort the actual bridge request signals', async () => {
  let firstSignal;
  const old = deferredBatch();
  const h = waveHarness([
    (...args) => {
      firstSignal = args[4];
      return old.promise;
    },
    [song('new', 'New singer', 'Fresh song')],
    [],
  ]);
  const first = h.api.startWave();
  await new Promise((resolve) => setImmediate(resolve)); // Policy preflight completes before a bridge signal exists.
  assert.equal(firstSignal.aborted, false);
  await h.api.startWave('energy');
  assert.equal(firstSignal.aborted, true);
  old.resolve([song('stale', 'Old singer', 'Old song')]);
  await first;
  assert.equal(h.plays.length, 1);
  assert.equal(h.plays[0].id, 'new');
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[2][4].aborted, false);
  const refill = deferredBatch();
  const second = waveHarness([[song('current', 'Artist', 'Current')], () => refill.promise]);
  await second.api.startWave();
  const pending = second.api.fetchMoreWaveTracks();
  second.api.stopWave();
  assert.equal(second.calls[1][4].aborted, true);
  refill.resolve([]);
  await pending;
  const third = waveHarness([() => new Promise((resolve) => setImmediate(() => resolve([])))]);
  const starting = third.api.startWave();
  await new Promise((resolve) => setImmediate(resolve));
  third.unmount();
  assert.equal(third.calls[0][4].aborted, true);
  await starting;
});

test('A quick skip adapts later music without replacing the announced next track', async () => {
  const current = { ...song('current-jazz', 'Current musician', 'Opening'), genre: 'Jazz' };
  const moreJazz = { ...song('more-jazz', 'Another jazz musician', 'Second'), genre: 'Jazz' };
  const rock = { ...song('rock', 'Rock musician', 'Third'), genre: 'Rock' };
  const h = waveHarness([[current, moreJazz, rock], []]);
  await h.api.startWave();
  h.queueRef.current = [
    current,
    moreJazz,
    { ...song('tail-jazz', 'Third jazz musician'), genre: 'Jazz' },
    rock,
  ].map((track) => ({ ...track, queueEntryRole: 'wave' }));
  h.queueIndexRef.current = 0;
  h.api.recordWavePlayback(current, 5, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.queueRef.current[0].id, current.id);
  assert.equal(h.queueRef.current[1].id, moreJazz.id);
  assert.equal(h.queueRef.current[2].id, rock.id);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[1][3].skippedTracks[0].genre, 'Jazz');
  assert.equal(h.calls[1][3].positiveTracks.length, 0);
});

test('Successful listening adapts later music while keeping the current and announced tracks', async () => {
  const current = { ...song('current-jazz', 'Current musician', 'Opening'), genre: 'Jazz' };
  const rock = { ...song('rock', 'Rock musician', 'Second'), genre: 'Rock' };
  const jazz = { ...song('more-jazz', 'Another musician', 'Third'), genre: 'Jazz' };
  const h = waveHarness([[current, rock, jazz], []]);
  await h.api.startWave();
  // Deliberately start with the less compatible pending order to verify the reaction itself.
  h.queueRef.current = [
    current,
    rock,
    { ...song('tail-rock', 'Another rock musician'), genre: 'Rock' },
    jazz,
  ].map((track) => ({ ...track, queueEntryRole: 'wave' }));
  h.queueIndexRef.current = 0;
  h.api.recordWavePlayback(current, 185, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.queueRef.current[0].id, current.id);
  assert.equal(h.queueRef.current[1].id, rock.id);
  assert.equal(h.queueRef.current[2].id, jazz.id);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[1][3].positiveTracks[0].genre, 'Jazz');
  assert.equal(h.calls[1][3].skippedTracks.length, 0);
});

test('Confirmed learning survives restart and reranks new artists independently of this session', async () => {
  const values = new Map(),
    storage = {
      getItem: (key) => values.get(key) || null,
      setItem: (key, value) => values.set(key, value),
    };
  const anchor = { ...song('anchor', 'Anchor musician', 'Anchor song'), genre: 'Jazz' };
  const first = waveHarness([[anchor]], [], storage);
  await first.api.startWave();
  first.api.handleWaveLike(anchor);
  const rock = { ...song('rock-new', 'Rock musician', 'Rock song'), genre: 'Rock' };
  const jazz = { ...song('jazz-new', 'Jazz musician', 'Jazz song'), genre: 'Jazz' };
  const second = waveHarness([[rock, jazz]], [], storage);
  await second.api.startWave();
  assert.ok(second.calls[0][1].some((track) => track.id === 'anchor'));
  assert.equal(second.calls[0][3].learnedTracks[0].genre, 'Jazz');
  assert.equal(second.calls[0][3].positiveTracks.length, 0);
  assert.equal(second.plays[0].id, 'jazz-new');
});

test('A restored learned track stays out of the Wave while disliked and returns after undo', async (t) => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
  };
  const anchor = song('anchor', 'Anchor musician', 'Anchor song');
  const first = waveHarness([[anchor]], [], storage);
  await first.api.startWave();
  first.api.handleWaveLike(anchor);
  first.api.recordWavePlayback(anchor, 195, 200);
  first.api.handleWaveDislike(anchor);
  first.unmount();
  let blocked = true;
  const second = waveHarness([[song('new', 'Other artist', 'New song')], []], [], storage);
  t.after(second.unmount);
  second.playback.isTrackDisliked = (id) => blocked && id === anchor.id;
  await second.api.startWave();
  assert.equal(second.calls[0][3].learnedTracks.length, 0);
  assert.equal(
    second.calls[0][1].some((track) => track.id === anchor.id),
    false,
  );
  blocked = false;
  second.api.handleWaveUndislike(anchor.id);
  await second.api.fetchMoreWaveTracks();
  assert.equal(second.calls[1][3].learnedTracks[0].id, anchor.id);
});

test('A sequence of actual unfamiliar skips updates the next provider request with a cautious novelty reduction', async () => {
  const initial = song('known', 'Known musician', 'Known song');
  const h = waveHarness([[initial], []], [{ deezer_id: 'liked', artist: 'Known musician' }]);
  await h.api.startWave();
  for (let i = 0; i < 3; i++) {
    const skipped = song('skip-' + i, 'Unfamiliar ' + i, 'New song ' + i);
    h.queueRef.current = [skipped];
    h.queueIndexRef.current = 0;
    h.api.recordWavePlayback(skipped, 5, 200);
  }
  await h.api.fetchMoreWaveTracks();
  assert.ok(h.calls[1][3].discoveryAdjustment < 0);
  assert.ok(h.calls[1][3].discoveryAdjustment >= -0.2);
  assert.equal(h.calls[1][3].learnedTracks.length, 0);
});

test('Errors and seek-to-end transitions never train the session toward rejection', async () => {
  const current = song('current', 'Musician', 'Song');
  const h = waveHarness([[current], []]);
  await h.api.startWave();
  h.api.recordWavePlayback(current, 5, 200, 'ended');
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[1][3].skippedTracks.length, 0);
  assert.deepEqual(Object.keys(h.calls[1][3].artistFeedback), []);
  assert.equal(h.calls[1][3].discoveryAdjustment, 0);
});

test('a new session clears temporary genre and artist reactions while retaining the lasting profile', async () => {
  let now = 100000;
  const anchor = { ...song('anchor', 'Jazz musician', 'Jazz anchor'), genre: 'Jazz' };
  const next = song('next', 'Next musician', 'Next tune');
  const values = new Map(),
    storage = {
      getItem: (key) => values.get(key) || null,
      setItem: (key, value) => values.set(key, value),
    };
  const h = waveHarness([[anchor], [next]], [], storage, () => now);
  await h.api.startWave();
  h.api.handleWaveLike(anchor);
  now += WAVE_SESSION_IDLE_MS + 1;
  await h.api.startWave('chill');
  const context = h.calls[1][3];
  assert.equal(context.positiveTracks.length, 0);
  assert.equal(context.skippedTracks.length, 0);
  assert.deepEqual(Object.keys(context.artistFeedback), []);
  assert.equal(context.learnedTracks[0].id, 'anchor');
});

test('Wave source selection is applied to startup, refill, and mismatched provider results', async () => {
  const yt = (id, title) => ({ ...song('yt_' + id, 'Artist', title), source: 'youtube' });
  const h = waveHarness([
    [song('wrong', 'Wrong', 'Wrong source'), yt('start', 'Start')],
    [song('wrong-refill', 'Wrong', 'Wrong refill'), yt('next', 'Next')],
  ]);
  h.api.setWaveSource('youtube');
  await h.api.startWave();
  await h.api.fetchMoreWaveTracks();
  assert.deepEqual(
    h.calls.map((call) => call[3].source),
    ['youtube', 'youtube'],
  );
  assert.deepEqual(
    Array.from(h.queueRef.current, (track) => track.source),
    ['youtube', 'youtube'],
  );
});

test('Changing the active wave source rebuilds its queue and failed changes restore the previous source', async () => {
  const sc = song('sc-start', 'Artist A', 'First'),
    yt = { ...song('yt_second', 'Artist B', 'Second'), source: 'youtube' };
  const h = waveHarness([[sc], [yt], [], [yt]]);
  await h.api.startWave('energy');
  h.api.setWaveSource('youtube');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.calls[1][0], 'energy');
  assert.equal(h.calls[1][3].source, 'youtube');
  assert.deepEqual(
    h.queueRef.current.map((track) => track.id),
    ['yt_second'],
  );
  h.api.setWaveSource('soundcloud');
  await new Promise((resolve) => setTimeout(resolve, 0));
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[3][3].source, 'youtube');
  assert.equal(h.queueRef.current[0].id, 'yt_second');
});

test('Listening feedback keeps the announced next wave track while learning from a skip', async () => {
  const current = song('current', 'Artist A', 'Current');
  const announced = song('announced', 'Artist A', 'Up next');
  const h = waveHarness([[current]]);
  await h.api.startWave();
  h.queueRef.current = [current, announced, song('other', 'Artist B', 'Another')];
  h.queueIndexRef.current = 0;
  h.api.recordWavePlayback(current, 5, 200);
  assert.equal(h.queueRef.current[1].id, announced.id);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[1][3].artistFeedback['artist a'], -0.6);
});

test('Background refill keeps the announced next track before newly ranked recommendations', async () => {
  const current = song('current', 'Artist A', 'Current');
  const announced = song('announced', 'Artist A', 'Up next');
  const h = waveHarness([[current], [song('new', 'Artist C', 'New discovery')]]);
  await h.api.startWave();
  h.queueRef.current = [current, announced, song('other', 'Artist B', 'Another')];
  h.queueIndexRef.current = 0;
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.queueRef.current[1].id, announced.id);
  assert.ok(h.queueRef.current.some((track) => track.id === 'new'));
});

const selection = (prefix, count = 25) =>
  Array.from({ length: count }, (_, i) =>
    song(prefix + '-' + i, prefix + ' musician ' + i, prefix + ' melody ' + i),
  );
function skipCurrent(h, seconds = 5, reason = 'skip') {
  const track = h.queueRef.current[h.queueIndexRef.current];
  h.api.recordWavePlayback(track, seconds, track.duration, reason);
  h.queueIndexRef.current++;
  return track;
}

test('Three early skips refresh candidates before queue exhaustion and keep the live current/announced prefix', async () => {
  const response = deferredBatch();
  const h = waveHarness([selection('initial'), () => response.promise]);
  await h.api.startWave();
  const skipped = Array.from({ length: 3 }, () => skipCurrent(h));
  assert.equal(
    h.calls.length,
    2,
    'Refresh starts with over twenty unplayed tracks still available',
  );
  assert.equal(h.calls[1][3].skippedTracks.length, 3);
  assert.ok(
    skipped.every((track) => h.calls[1][3].skippedTracks.some((item) => item.id === track.id)),
  );
  const prefix = h.queueRef.current.slice(0, h.queueIndexRef.current + 2).map((track) => track.id);
  const existing = h.queueRef.current.map((track) => track.id);
  const waiter = h.api.fetchMoreWaveTracks();
  response.resolve(selection('fresh'));
  await waiter;
  assert.deepEqual(
    Array.from(h.queueRef.current.slice(0, prefix.length), (track) => track.id),
    prefix,
  );
  assert.ok(existing.every((id) => h.queueRef.current.some((track) => track.id === id)));
  assert.ok(h.queueRef.current.some((track) => track.id.startsWith('fresh-')));
  assert.equal(h.plays.length, 1, 'A background refresh never calls playTrack');
  assert.ok(h.logs.some((message) => message.includes('reason=refresh')));
});

test('A refresh supersedes an older refill while its waiters continue waiting for the fresh batch', async () => {
  const old = deferredBatch(),
    fresh = deferredBatch();
  const h = waveHarness([selection('initial'), () => old.promise, () => fresh.promise]);
  await h.api.startWave();
  let completed = false;
  const waiter = h.api.fetchMoreWaveTracks().then(() => {
    completed = true;
  });
  for (let i = 0; i < 3; i++) skipCurrent(h);
  assert.equal(h.calls[1][4].aborted, true);
  assert.equal(h.calls.length, 2, 'Only one provider batch is active');
  old.resolve(selection('obsolete'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.length, 3);
  assert.equal(completed, false);
  assert.equal(h.api.isFetchingMoreWaveRef.current, true);
  assert.equal(h.calls[2][3].skippedTracks.length, 3);
  const announced = h.queueRef.current[h.queueIndexRef.current + 1].id;
  fresh.resolve(selection('fresh', 100));
  await waiter;
  assert.ok(!h.queueRef.current.some((track) => track.id.startsWith('obsolete-')));
  assert.equal(h.queueRef.current[h.queueIndexRef.current + 1].id, announced);
  assert.ok(h.queueRef.current.length - h.queueIndexRef.current - 1 <= 50);
  assert.ok(h.logs.some((message) => message.includes('reason=refresh')));
  assert.equal(h.api.isFetchingMoreWaveRef.current, false);
});

test('A refresh supersedes a refill whose candidates are already being sorted', async () => {
  const sorting = deferredBatch(),
    fresh = deferredBatch();
  const obsolete = song('obsolete', 'Radiohead', 'Paranoid Android');
  let delayed = false;
  const h = waveHarness(
    [selection('initial'), [obsolete], () => fresh.promise],
    [],
    undefined,
    Date.now,
    undefined,
    async (...args) => {
      if (!delayed && args[0].some((track) => track.id === obsolete.id)) {
        delayed = true;
        await sorting.promise;
      }
      return queue.resequenceWaveQueue(...args);
    },
  );
  await h.api.startWave();
  let completed = false;
  const refill = h.api.fetchMoreWaveTracks().then(() => {
    completed = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delayed, true);
  for (let i = 0; i < 3; i++) skipCurrent(h);
  assert.equal(h.calls[1][4].aborted, true);
  sorting.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2][3].skippedTracks.length, 3);
  assert.equal(completed, false);
  fresh.resolve([song('replacement', 'The Cure', 'Pictures of You')]);
  await refill;
  assert.ok(h.queueRef.current.some((track) => track.id === 'replacement'));
  assert.ok(!h.queueRef.current.some((track) => track.id === obsolete.id));
});

test('Refresh failures and empty replies retain all queued music and release the loading flag', async () => {
  for (const reply of [
    [],
    () => {
      throw new Error('Temporary provider failure');
    },
  ]) {
    const h = waveHarness([selection('initial'), reply]);
    await h.api.startWave();
    for (let i = 0; i < 3; i++) skipCurrent(h);
    const ids = h.queueRef.current.map((track) => track.id);
    await h.api.fetchMoreWaveTracks();
    assert.deepEqual(
      Array.from(h.queueRef.current, (track) => track.id),
      ids,
    );
    assert.equal(h.api.isFetchingMoreWaveRef.current, false);
    assert.equal(h.plays.length, 1);
  }
});

test('Immediate navigation skips do not trigger catalog refresh or fabricate taste evidence', async () => {
  const h = waveHarness([selection('initial')]);
  await h.api.startWave();
  for (let i = 0; i < 3; i++) skipCurrent(h, 0);
  assert.equal(h.calls.length, 1);
});

test('Discovery skips stay in discovery after switching modes, including cancellation of a running refresh', async () => {
  const pending = deferredBatch();
  const h = waveHarness([
    selection('discovery'),
    () => pending.promise,
    selection('ordinary'),
    selection('resumed'),
  ]);
  await h.api.startWave('discover');
  for (let i = 0; i < 3; i++) skipCurrent(h);
  const oldRequest = h.api.fetchMoreWaveTracks();
  await h.api.startWave('default');
  const ordinary = h.calls[2][3];
  assert.equal(ordinary.discoveryAdjustment, 0);
  assert.equal(ordinary.skippedTracks.length, 0);
  assert.deepEqual(Object.keys(ordinary.artistFeedback), []);
  assert.equal(ordinary.recentTracks.length, 3, 'Heard music remains excluded across modes');
  await h.api.startWave('discover');
  const resumed = h.calls[3][3];
  assert.ok(resumed.discoveryAdjustment < 0 && resumed.discoveryAdjustment >= -0.1);
  assert.equal(resumed.skippedTracks.length, 3);
  assert.ok(Object.values(resumed.artistFeedback).every((value) => value >= -0.3));
  pending.resolve(selection('obsolete'));
  await oldRequest;
  assert.ok(!h.queueRef.current.some((track) => track.id.startsWith('obsolete-')));
});

test('A failed mode start restores the old mode reactions and keeps its seed out of that mode', async () => {
  const h = waveHarness([selection('ordinary'), [], []]);
  await h.api.startWave();
  const current = h.queueRef.current[0];
  h.api.recordWavePlayback(current, 5, 200);
  const seed = song('discovery-seed', 'Selected musician', 'Selected song');
  await h.api.startWave('discover', seed);
  assert.equal(h.calls[1][3].positiveTracks[0].id, seed.id);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls[2][0], 'default');
  assert.equal(h.calls[2][3].skippedTracks[0].id, current.id);
  assert.ok(!h.calls[2][1].some((track) => track.id === seed.id));
});

test('Repeated refresh triggers respect cooldown and bound the pending queue without dropping existing entries', async () => {
  let now = 100000;
  const h = waveHarness(
    [selection('initial'), selection('first', 100), selection('second', 100)],
    [],
    undefined,
    () => now,
  );
  await h.api.startWave();
  for (let i = 0; i < 3; i++) skipCurrent(h);
  await h.api.fetchMoreWaveTracks();
  assert.ok(h.queueRef.current.length - h.queueIndexRef.current - 1 <= 50);
  for (let i = 0; i < 6; i++) skipCurrent(h);
  assert.equal(h.calls.length, 2, 'A skip storm does not create more requests');
  now += 60001;
  skipCurrent(h);
  const ids = h.queueRef.current.map((track) => track.id);
  await h.api.fetchMoreWaveTracks();
  assert.equal(h.calls.length, 3);
  assert.ok(ids.every((id) => h.queueRef.current.some((track) => track.id === id)));
  assert.ok(h.queueRef.current.length - h.queueIndexRef.current - 1 <= 50);
});

test('Batch merging lets version ranking choose a regular recording even when its slower copy arrives first', async () => {
  const slow = song('slowed', 'New musician', 'New song (Slowed)');
  const regular = song('regular', 'New musician', 'New song');
  const h = waveHarness([[song('current', 'Current musician', 'Current song')], [slow, regular]]);
  await h.api.startWave();
  await h.api.fetchMoreWaveTracks();
  assert.ok(h.queueRef.current.some((track) => track.id === regular.id));
  assert.ok(!h.queueRef.current.some((track) => track.id === slow.id));
});

test('Delayed worker results rebase on navigation and preserve the newly announced prefix', async () => {
  const current = song('worker-current', 'Artist A', 'Opening'),
    next = song('worker-next', 'Artist B', 'Next'),
    announced = song('worker-announced', 'Artist C', 'Announced'),
    tail = song('worker-tail', 'Artist D', 'Tail');
  let delay = false;
  const jobs = [];
  const calculate = async (...args) => {
    const result = queue.resequenceWaveQueue(...args);
    if (delay) await new Promise((resolve) => jobs.push(resolve));
    return result;
  };
  const h = waveHarness(
    [[current, next, announced, tail]],
    [],
    undefined,
    Date.now,
    undefined,
    calculate,
  );
  await h.api.startWave();
  h.queueRef.current = [current, next, announced, tail];
  h.queueIndexRef.current = 0;
  delay = true;
  h.api.recordWavePlayback(current, 5, 200);
  assert.equal(jobs.length, 1);
  h.queueIndexRef.current = 1;
  jobs.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(jobs.length, 1, 'stale calculation must rerun against the new position');
  assert.equal(h.queueRef.current[2], announced, 'must not apply the stale result');
  jobs.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(Array.from(h.queueRef.current.slice(0, 3)), [current, next, announced]);
  assert.equal(h.calls.length, 1, 'navigation rebase must not fetch another provider batch');
  h.unmount();
});
test('A delayed worker response cannot overwrite a queue after wave stop', async () => {
  const current = song('worker-stop', 'Artist A', 'Opening');
  let delay = false,
    finish;
  const calculate = async (...args) => {
    const result = queue.resequenceWaveQueue(...args);
    if (delay) await new Promise((resolve) => (finish = resolve));
    return result;
  };
  const h = waveHarness(
    [[current, song('worker-other', 'Artist B', 'Other')]],
    [],
    undefined,
    Date.now,
    undefined,
    calculate,
  );
  await h.api.startWave();
  delay = true;
  h.api.recordWavePlayback(current, 5, 200);
  h.api.stopWave();
  const replacement = [song('manual', 'Manual Artist', 'Manual track')];
  h.queueRef.current = replacement;
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.queueRef.current, replacement);
  h.unmount();
});

test('Refill exposure remembers only candidates retained by the final worker sequence', async () => {
  let computations = 0;
  const kept = song('keep', 'New One', 'Silver'),
    dropped = song('drop', 'New Two', 'Garden');
  const h = waveHarness(
    [[song('current', 'Known')], [kept, dropped]],
    [],
    undefined,
    Date.now,
    undefined,
    async (...args) => {
      computations++;
      return computations === 1 ? args[0] : args[0].filter((track) => track.id !== 'drop');
    },
  );
  await h.api.startWave();
  await h.api.fetchMoreWaveTracks();
  await h.api.fetchMoreWaveTracks();
  const offered = h.calls[2][3].offeredTracks;
  assert.ok(offered.some((track) => track.id === 'keep'));
  assert.ok(!offered.some((track) => track.id === 'drop'));
  assert.equal(
    h.queueRef.current.some((track) => track.id === 'drop'),
    false,
  );
});

test('Wave profiles preserve old numeric likes, artist familiarity and seed weights across formats', () => {
  const profile = createWaveTasteProfile(
    () => true,
    () => false,
  );
  const oldLike = {
    deezer_id: 741,
    artist_name: 'Arches',
    title: 'Water',
    album: 'River',
    duration: '184',
    preview_url: 'local-preview',
  };
  profile.apply({ likes: [oldLike], artists: [{ name: 'Bridges' }] }, []);
  const [seed] = profile.tracks;
  assert.equal(seed.id, '741');
  assert.equal(seed.preview, 'local-preview');
  assert.equal(seed.album.title, 'River');
  assert.equal(seed.artist.name, 'Arches');
  assert.equal(seed.duration, 184);
  assert.equal(seed.waveSeedWeight, 2);
  assert.equal(profile.isNovelTrack(seed), 0);
  assert.equal(profile.isNovelTrack(song('sc_5', 'Bridges')), 0.5);
  const familiarNames = profile.familiarArtists;
  profile.apply({ waveSeeds: [seed], familiarNames }, []);
  assert.deepEqual(profile.tracks, [seed]);
  assert.deepEqual(profile.familiarArtists, familiarNames);
  assert.equal(profile.isNovelTrack(song('sc_5', 'Bridges')), 0.5);
});
