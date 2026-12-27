import crypto from 'node:crypto';
import { withWaveTextCache, cachedWaveText } from '../src/shared/compute/waveTextCache.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  initializeRustCompute,
  createWaveSongMatrix,
  compareWaveSongBatch,
  createSongDeduplicator,
} from '../src/shared/compute/waveSongMatrix.ts';
import { buildWaveSongIdentity } from '../src/shared/utils/waveIdentity.ts';
import { areSameWaveSong as legacySameWaveSong } from './fixtures/waveBeforeFullRust.mjs';
import { waveComputeFixture } from './helpers/waveComputeFixture.mjs';
import { sequenceWaveTracks } from '../src/shared/utils/waveQueue.ts';
import { sequenceWaveTracks as referenceSequence } from './fixtures/waveSequenceReference.mjs';

const bytes = fs.readFileSync(new URL('../public/compute/soso-core.wasm', import.meta.url));
assert.equal(await initializeRustCompute(bytes), true, 'The actual Rust artifact must initialize');
const tokenPool = [
  'golden',
  'horizon',
  'mountain',
  'martin',
  'martine',
  'chapter1',
  'chapter2',
  'abcdefgh',
  'abcdefxy',
  'fool',
  'foo',
  'go',
  'Слушать',
  'любовь',
  '𐐀𐐨abcd',
  '\ud800abcd',
  '\udfffabcd',
  '١٢abcd',
  'ǅuro',
  '１２abcd',
  '🇷🇺title',
  'home',
  'snowfall',
  'memories',
  'ocean',
];
let seed = 0x579ab13;
const random = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
};
function printSong(index) {
  const tokens = Array.from(
    { length: Math.floor(random() * 6) },
    () => tokenPool[Math.floor(random() * tokenPool.length)],
  );
  return {
    artists: index % 7 ? ['artist' + (index % 5)] : [],
    print: {
      tokens,
      set: new Set(tokens),
      variants: new Set(index % 9 === 0 ? ['live'] : []),
      dur: index % 4 ? 200 + (index % 15) : 0,
    },
  };
}
// Keep the historical reference fixture intact for before/after benchmarks.
function areSameWaveSong(left, right) {
  const [small, large] = [left, right].sort(
    (a, b) => a.print.tokens.length - b.print.tokens.length,
  );
  const tokens = small.print.tokens;
  if (tokens.length === large.print.tokens.length) {
    const family = (song) => ({ ...song, print: { ...song.print, dur: 0 } });
    return legacySameWaveSong(family(left), family(right));
  }
  const delta = Math.abs(left.print.dur - right.print.dur);
  return (
    tokens.length === 1 &&
    large.print.tokens.length >= 3 &&
    large.print.tokens.length <= 6 &&
    large.print.tokens.at(-1) === tokens[0] &&
    tokens[0].length >= 6 &&
    !/\p{N}/u.test(tokens[0]) &&
    left.artists.length >= 2 &&
    right.artists.length >= 2 &&
    left.artists.some((artist) => right.artists.includes(artist)) &&
    left.print.dur > 0 &&
    right.print.dur > 0 &&
    delta <= Math.min(20, Math.max(left.print.dur, right.print.dur) * 0.18)
  );
}
test('Rust ordered matching agrees with JavaScript for UTF-16, typo, duration and variant edge cases', () => {
  const songs = Array.from({ length: 140 }, (_, i) => printSong(i)),
    recent = songs.slice(35, 110),
    offered = songs.slice(15, 65);
  const matrix = createWaveSongMatrix(songs, recent, offered);
  assert.ok(matrix, 'Fixture must use Rust, not fallback');
  for (let i = 0; i < songs.length; i++) {
    assert.equal(
      matrix.wasHeard(i),
      recent.some((song) => areSameWaveSong(song, songs[i])),
      'recent ' + i,
    );
    assert.equal(
      matrix.wasOffered(i),
      offered.some((song) => areSameWaveSong(song, songs[i])),
      'offered ' + i,
    );
    for (let j = 0; j < songs.length; j++)
      assert.equal(
        matrix.sameSong(i, j),
        areSameWaveSong(songs[i], songs[j]),
        'ordered pair ' + i + ',' + j,
      );
  }
});
const track = (i, title, artist) => ({
  id: 'sc_' + i,
  title,
  artist: { name: artist },
  album: { title: i % 3 ? 'Single' : 'Album' },
  duration: 120 + (i % 260),
  source: i % 2 ? 'youtube' : 'soundcloud',
});

test('Batched directed comparisons agree with individual matching for Unicode and version edges', () => {
  const songs = Array.from({ length: 80 }, (_, i) => printSong(i));
  for (const right of songs) {
    for (let start = 0; start < songs.length; start += 64) {
      const left = songs.slice(start, start + 64);
      const flags = compareWaveSongBatch(left, right);
      assert.deepEqual(
        [...flags].map((value) => Boolean(value & 1)),
        left.map((song) => areSameWaveSong(song, right)),
      );
    }
  }
  assert.throws(() => compareWaveSongBatch([], songs[0]), /batch size/);
  assert.throws(() => compareWaveSongBatch(songs, songs[0]), /batch size/);
});

test('Batched deduplication preserves conditional acceptance and independent interleaved consumers', () => {
  const songs = Array.from({ length: 96 }, (_, i) => printSong(i));
  const dedupers = [
    createSongDeduplicator(songs, (song) => song),
    createSongDeduplicator(songs, (song) => song),
  ];
  const accepted = [[], []];
  for (let i = 0; i < songs.length; i++) {
    for (let consumer = 0; consumer < 2; consumer++) {
      const duplicate = accepted[consumer].some((old) => areSameWaveSong(songs[old], songs[i]));
      assert.equal(dedupers[consumer].hasDuplicate(i), duplicate);
      if (!duplicate && i % (consumer + 3) !== 0) {
        dedupers[consumer].accept(i);
        accepted[consumer].push(i);
      }
    }
  }
});
function scenario(count, historyCount) {
  const words = [
    'Golden Horizon',
    'Silent Mountain',
    'Winter Ocean',
    'Burning Sunrise',
    'Lost Memory',
    'Маленький город',
    'Вечный рассвет',
    'After The Storm',
  ];
  const all = Array.from({ length: count + historyCount + 80 }, (_, i) =>
    track(
      i,
      words[i % words.length] +
        ' ' +
        tokenPool[i % tokenPool.length] +
        (i % 7 === 0 ? ' (Live)' : i % 11 === 0 ? ' (Slowed)' : ''),
      'Artist ' + (i % 29),
    ),
  );
  return {
    tracks: all.slice(0, count),
    options: {
      recentTracks: all.slice(count, count + historyCount),
      offeredTracks: all.slice(count + historyCount),
      recentArtists: ['Artist 2', 'Artist 4'],
      artistFeedback: new Map([
        ['artist 2', -0.9],
        ['artist 4', 0.7],
      ]),
    },
  };
}
test('All six wave modes preserve complete track ordering with the Rust kernel enabled', () => {
  for (const [count, history] of [
    [60, 40],
    [120, 300],
    [200, 300],
  ]) {
    const { tracks, options } = scenario(count, history);
    for (const mood of ['default', 'energy', 'chill', 'discover', 'mix', 'favorites']) {
      assert.deepEqual(
        sequenceWaveTracks(tracks, mood, ['Artist 2', 'Artist 6'], 25, options),
        referenceSequence(tracks, mood, ['Artist 2', 'Artist 6'], 25, options),
        mood + ' ' + count,
      );
    }
  }
});
test('Rust matrices remain owned by their batch and dense batching stays bounded', () => {
  const songs = Array.from({ length: 90 }, (_, i) =>
    buildWaveSongIdentity(track(i, 'Golden horizon ' + i, 'Artist ' + (i % 4))),
  );
  const first = createWaveSongMatrix(songs, [], []);
  assert.ok(first);
  const before = first.sameSong(0, 1);
  const changed = songs.map((song, i) => ({ ...song, artists: ['new' + i] }));
  assert.ok(createWaveSongMatrix(changed, [], []));
  assert.equal(
    first.sameSong(0, 1),
    before,
    'A later WASM allocation must not overwrite an earlier result',
  );
  assert.equal(createWaveSongMatrix(Array(4097).fill(songs[0]), [], []), null);
  assert.equal(
    createWaveSongMatrix(songs.slice(0, 2), [], []),
    null,
    'Tiny batches avoid a dense matrix; individual comparisons still use Rust',
  );
});
test('Actual Rust ABI rejects malformed input and has no imported host capabilities', async () => {
  const module = await WebAssembly.compile(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const instance = await WebAssembly.instantiate(module),
    e = instance.exports;
  assert.equal(e.abi_version(), 18);
  for (const removed of [
    'recording_match',
    'app_release',
    'app_update_backoff',
    'wave_memory_ttl',
    'taste_age_weight',
    'taste_history_score',
    'demux_reset',
    'demux_push',
    'demux_finish',
    'demux_boundary',
    'music_affinity',
    'bounded_genre_score',
    'wave_discovery_target',
  ])
    assert.equal(removed in e, false, removed);
  assert.throws(() => e.memory.grow(1025), RangeError, 'WASM memory is capped at 64 MiB');
  assert.equal(e.reserve(8 * 1024 * 1024 + 1), 0);
  assert.equal(e.calculate(8 * 1024 * 1024 + 1), -1);
  const pointer = e.reserve(2);
  new Uint8Array(e.memory.buffer, pointer, 2).set([255, 255]);
  assert.equal(e.calculate(2), -1);
});
test('A missing or corrupt required Rust artifact never activates a JS scorer', async () => {
  const api = await waveComputeFixture();
  assert.equal(await api.initializeRustCompute(new Uint8Array([0, 1, 2, 3])), false);
  assert.throws(() => api.sequenceWaveTracks([track(1, 'Song', 'Artist')], 'default', []), /Rust/);
});

test('Generated Rust artifact matches the current source and build settings', () => {
  const hash = crypto.createHash('sha256');
  for (const file of [
    'Cargo.toml',
    'Cargo.lock',
    'src/lib.rs',
    'src/ranking.rs',
    'src/sequence.rs',
    'src/search.rs',
    'src/import_match.rs',
    'src/loudness.rs',
    'src/recording_loudness.rs',
    'src/recording_identity.rs',
    'src/discovery.rs',
    'src/recommendations.rs',
    'src/metadata.rs',
    'src/daily.rs',
    'src/wave_pool.rs',
    'src/queue.rs',
    'src/playback.rs',
    'src/provider_policy.rs',
    'src/provider_policy/soundcloud.rs',
    'src/provider_policy/youtube.rs',
    'src/text.rs',
    'src/library.rs',
    'src/library_schema.sql',
    'src/library_backup.rs',
    'src/library_history.rs',
    'src/library_stats.rs',
    'src/library_taste.rs',
    'src/wave_learning.rs',
    'src/wave_memory.rs',
    'src/wave_preferences.rs',
    'src/wave_refresh.rs',
    'src/wave_scheduler.rs',
  ])
    hash.update(fs.readFileSync(new URL('../native/compute-core/' + file, import.meta.url)));
  hash.update(fs.readFileSync(new URL('../scripts/native/buildComputeCore.mjs', import.meta.url)));
  for (const file of [
    'src/shared/compute/rustCore.ts',
    'src/shared/compute/audioCore.ts',
    'src/shared/compute/normalizationWorklet.ts',
    'src/shared/utils/logger.ts',
  ])
    hash.update(fs.readFileSync(new URL('../' + file, import.meta.url)));
  const metadata = JSON.parse(
    fs.readFileSync(new URL('../public/compute/soso-core.json', import.meta.url)),
  );
  assert.equal(metadata.sourceSha256, hash.digest('hex'));
  assert.equal(metadata.wasmSha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.equal(metadata.abi, 18);
  assert.equal(
    metadata.workletSha256,
    crypto
      .createHash('sha256')
      .update(fs.readFileSync(new URL('../public/compute/soso-normalization.js', import.meta.url)))
      .digest('hex'),
  );
});
test('Text memo is bounded, nested and released after errors and between batches', () => {
  let calls = 0;
  const compute = (value) => {
    calls++;
    return value.toLowerCase();
  };
  withWaveTextCache(() => {
    for (let i = 0; i < 2100; i++) cachedWaveText('artist', 'Artist' + i, compute);
    assert.equal(calls, 2100);
    withWaveTextCache(() => cachedWaveText('artist', 'Artist0', compute));
    assert.equal(calls, 2100);
    cachedWaveText('artist', 'Artist2099', compute);
    assert.equal(calls, 2101, 'Entries beyond the bound are not retained');
  });
  cachedWaveText('artist', 'Artist0', compute);
  assert.equal(calls, 2102);
  assert.throws(() =>
    withWaveTextCache(() => {
      cachedWaveText('title', 'X', compute);
      throw Error('cancel');
    }),
  );
  const before = calls;
  cachedWaveText('title', 'X', compute);
  assert.equal(calls, before + 1);
});

test('Packing stops at its token budget and does not disable later valid Rust work', () => {
  const oversized = Array.from({ length: 200 }, (_, i) => {
    const tokens = Array.from({ length: 129 }, (_, j) => 'unique' + i + 'token' + j);
    return {
      artists: ['artist'],
      print: { tokens, set: new Set(tokens), variants: new Set(), dur: 0 },
    };
  });
  assert.throws(() => createWaveSongMatrix(oversized, [], []), /identity|limit/);
  const valid = Array.from({ length: 90 }, (_, i) =>
    buildWaveSongIdentity(track(i, 'Golden horizon ' + i, 'Artist')),
  );
  assert.ok(
    createWaveSongMatrix(valid, [], []),
    'Unsupported input must leave the kernel available',
  );
});
