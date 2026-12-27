import { WaveEngine } from '../src/desktop/main/services/waveEngine.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPersonalWave, personalWave } from '../src/shared/services/wavePersonal.ts';
import { transitionCost } from '../src/shared/services/waveRotation.ts';
import { BeatFeatures } from '../src/shared/compute/beatFeatures.ts';
import { sequenceWaveTracks } from '../src/shared/utils/waveQueue.ts';
import { validateWaveContext } from '../src/desktop/main/ipc/waveInput.ts';
import { waveModePlan } from '../src/desktop/main/services/waveModePlan.ts';
import {
  attributeWaveBatch,
  WaveQualityEpisode,
  markWaveLike,
  summarizeWaveQuality,
} from '../src/shared/services/waveQuality.ts';

const day = 86400000;
const song = (id, genre = 'rock', source = 'youtube') => ({
  id,
  source,
  genre,
  artist: { name: 'Band ' + id },
  title: 'Melody ' + id,
  duration: 200,
  waveModeGroup: 'same',
  queueEntryRole: 'wave',
});

test('Long-term, weekly and session contributions stay separate and expire', () => {
  let now = day;
  const wave = createPersonalWave(undefined, () => now);
  wave.configure([song('save', 'pop')], 5);
  wave.remember(song('listen', 'rock'), 'listen', 5);
  const bias = () => new Map(wave.styleBias('default'));
  assert.equal(bias().get('pop'), 0.45);
  assert.equal(bias().get('rock'), 0.55);
  assert.equal(waveModePlan('default', ['pop'], [], [], [], [...bias()]).queries[0], 'rock');
  now += day;
  assert.equal(bias().get('rock'), 0.3);
  wave.configure([], 6);
  assert.equal(bias().size, 0);
  wave.remember(song('again', 'jazz'), 'playlist', 6);
  assert.equal(wave.read(song('again', 'jazz')).evidence.explicit, true);
  now += 8 * day;
  assert.equal(bias().size, 0);
  assert.throws(() => validateWaveContext({ styleBias: [['rock', Infinity]] }));
  assert.throws(() => validateWaveContext({ styleBias: [['private-name', 1]] }));
});

test('Reactions adapt only pending automatic slots and decay independently by mode', () => {
  let now = day;
  const wave = createPersonalWave(undefined, () => now);
  const queue = [
    song('a'),
    song('b'),
    { ...song('manual'), queueEntryRole: 'manual' },
    song('c'),
    song('d', 'jazz'),
  ];
  const penalty = () => new Map(wave.styleBias('default')).get('rock');
  wave.rate(song('one'), 'default', -0.6);
  const first = penalty();
  assert.ok(first < 0);
  wave.rate(song('one'), 'default', -0.6);
  assert.equal(penalty(), first);
  wave.rate(song('two'), 'default', -0.6);
  assert.ok(penalty() < first);
  const next = wave.adapt(queue, 1, 'default');
  assert.deepEqual(next.slice(0, 3), queue.slice(0, 3));
  assert.equal(next[3].id, 'd');
  assert.deepEqual(wave.styleBias('mix'), []);
  const plan = () => waveModePlan('default', ['rock'], [], [], [], wave.styleBias('default'));
  assert.ok(!plan().queries.includes('rock'));
  const before = penalty();
  now += 5 * 60000;
  assert.ok(penalty() > before && penalty() < 0);
  now += 30 * 60000;
  assert.equal(plan().queries[0], 'rock');
  wave.rate(song('one'), 'default', 0.8);
  assert.ok(penalty() > 0);
});

test('Recent heavy rotation fades and an older favourite can resurface', () => {
  let now = day;
  const wave = createPersonalWave(undefined, () => now);
  const a = song('one'),
    b = song('two');
  for (let i = 0; i < 6; i++) wave.remember(a, 'listen', 0);
  assert.equal(wave.rotate([a, b], 'default')[0], b);
  now += 65 * day;
  assert.equal(wave.rotate([b, a], 'default')[0], a);
  assert.equal(wave.rotate([b, a], 'discover')[0], b);
  wave.remember(b, 'return', 0);
  assert.equal(wave.read(b).evidence.explicit, true);
});

test('The passive meter distinguishes bass, high frequencies and dynamics without keeping audio', () => {
  const measure = (hz, pulse) => {
    const meter = new BeatFeatures(),
      chunk = new Float32Array(480);
    for (let i = 0; i < 1200; i++) {
      for (let j = 0; j < chunk.length; j++)
        chunk[j] =
          Math.sin(((480 * i + j) * 2 * Math.PI * hz) / 48000) *
          (pulse && i % 50 > 10 ? 0.02 : 0.3);
      meter.push(chunk);
    }
    return meter.read();
  };
  const low = measure(60, false),
    high = measure(7000, true);
  assert.ok(low.bass > high.bass && low.brightness < high.brightness && high.treble > low.treble);
  assert.ok(high.dynamicRangeDb > 15 && low.dynamicRangeDb < 2);
  assert.ok(high.rhythm > 0 && high.instrumentalHint >= 0 && high.instrumentalHint <= 1);
  assert.ok(transitionCost(low, high) > transitionCost(low, low));
  assert.equal(transitionCost(low, undefined), 0);
});

test('Balanced station targets are attainable with three equally supplied familiarity classes', () => {
  const make = (prefix, group) =>
    Array.from({ length: 25 }, (_, i) => ({ ...song(prefix + i), waveModeGroup: group }));
  const saved = make('save', 'library').map((t) => ({ ...t, waveSeedWeight: 2 }));
  const known = make('known', 'familiar'),
    fresh = make('fresh', 'same');
  for (const [mood, expected] of [
    ['default', [7, 7, 6]],
    ['mix', [5, 5, 10]],
    ['discover', [1, 3, 16]],
    ['energy', [6, 7, 7]],
    ['chill', [6, 7, 7]],
  ]) {
    const candidates = [...saved, ...known, ...fresh].map((t) => ({
      ...t,
      genre: mood === 'chill' ? 'ambient' : 'metal',
    }));
    const result = sequenceWaveTracks(
      candidates,
      mood,
      [...known, ...saved].map((t) => t.artist.name),
      20,
      { tasteTracks: saved, novelty: 'balanced' },
      true,
    );
    assert.deepEqual(
      ['heard', 'unheard_known_artist', 'unheard_new_artist'].map(
        (kind) => result.filter((t) => t.waveFamiliarity === kind).length,
      ),
      expected,
      mood,
    );
  }
});

test('Provider blocks can be spread across a refill without touching the announced prefix', () => {
  const wave = createPersonalWave();
  const queue = Array.from({ length: 24 }, (_, i) => ({
    ...song('track' + i, 'metal', i < 12 ? 'soundcloud' : 'youtube'),
    waveModeGroup: i < 12 ? 'same' : 'unknown',
  }));
  const tail = wave.rotateSlots(
    queue,
    queue.slice(2).map((_, i) => i + 2),
    'energy',
  );
  const all = [...queue.slice(0, 2), ...tail];
  assert.equal(new Set(all).size, 24);
  assert.ok(!/s{4}|y{4}/.test(all.map((t) => t.source[0]).join('')));
});

test('Quality measures the first start, unique new artist likes and actual energy agreement', () => {
  const events = [],
    emit = (e) => events.push(e);
  const [track] = attributeWaveBatch([song('yt_quality')], 'energy', [], emit, undefined, {
    source: 'youtube',
    revision: 0,
    startedAt: Date.now() - 400,
  });
  const ep = new WaveQualityEpisode(track, 'sample', emit);
  ep.started();
  ep.started();
  personalWave.measure(track, { bpm: 140, energy: 0.89, seconds: 24 });
  ep.finish(180, 200, 'ended');
  markWaveLike(track, emit);
  const [report] = summarizeWaveQuality([...events, ...events]);
  assert.equal(report.likedNewArtists, 1);
  assert.equal(report.measuredMoodMatchRate, 1);
  assert.equal(report.firstStarts, 1);
  assert.ok(report.meanFirstStartMs >= 400);
});

test('The artist cap includes previous offers while preserving short catalogues', () => {
  const repeats = Array.from({ length: 12 }, (_, i) => ({
    ...song('single' + i),
    artist: { name: 'Soloist' },
  }));
  const others = Array.from({ length: 16 }, (_, i) => song('artist' + i));
  const rank = (tracks) =>
    WaveEngine.rankBatch(
      { mood: 'default', plan: {}, seeds: [], artists: [] },
      {},
      [repeats[0]],
      false,
      tracks,
    );
  const batch = rank([...repeats.slice(1), ...others]);
  assert.ok(batch.length >= 16);
  assert.ok(batch.filter((t) => t.artist.name === 'Soloist').length <= 2);
  assert.equal(rank(repeats.slice(1, 7)).length, 6);
});

test('Balanced station responds to learned novelty and artist reactions on an identical pool', () => {
  const make = (prefix, group) =>
    Array.from({ length: 25 }, (_, i) => ({ ...song(prefix + i), waveModeGroup: group }));
  const saved = make('save', 'library').map((t) => ({ ...t, waveSeedWeight: 2 }));
  const known = make('known', 'familiar'),
    fresh = make('fresh', 'same');
  const count = (discoveryAdjustment, feedback = 0) =>
    sequenceWaveTracks(
      [...saved, ...known, ...fresh],
      'default',
      [...saved, ...known].map((t) => t.artist.name),
      20,
      {
        tasteTracks: saved,
        novelty: 'balanced',
        discoveryAdjustment,
        artistFeedback: new Map(fresh.map((t) => [t.artist.name.toLowerCase(), feedback])),
      },
      true,
    ).filter((t) => t.waveFamiliarity === 'unheard_new_artist').length;
  assert.ok(count(-0.2) < count(0) && count(0) < count(0.2));
  assert.ok(count(0, -2) < count(0, 2));
});
