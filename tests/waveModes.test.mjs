import { WaveEngine } from '../src/desktop/main/services/waveEngine.ts';
import { SoundCloudService } from '../src/desktop/main/services/soundcloud.ts';
import { LastFmService } from '../src/desktop/main/services/lastfm.ts';
import { waveModePlan } from '../src/desktop/main/services/waveModePlan.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sequenceWaveTracks, resequenceWaveQueue } from '../src/shared/utils/waveQueue.ts';
import { selectWaveMoodSeeds } from '../src/shared/utils/waveRecommendations.ts';
import { waveMusicProfile } from '../src/shared/utils/waveMusicProfile.ts';
import { fillWaveMoodCandidates } from '../src/desktop/main/services/waveMoodCandidates.ts';
import { WaveCandidatePool } from '../src/desktop/main/services/waveCandidatePool.ts';

const song = (id, genre, artist = `Musician ${id}`) => ({
  id,
  title: `Melody ${id}`,
  artist: { name: artist },
  album: { title: 'Single' },
  duration: 200,
  source: 'soundcloud',
  genre,
});

for (const [mood, matchingGenre, oppositeGenre, direction] of [
  ['energy', 'Metal', 'Ambient', 1],
  ['chill', 'Ambient', 'Metal', -1],
]) {
  test(`${mood} remains audible across a batch despite opposite likes and recent successes`, () => {
    const matching = Array.from({ length: 16 }, (_, i) => song(`fit-${i}`, matchingGenre));
    const opposite = Array.from({ length: 16 }, (_, i) => song(`opposite-${i}`, oppositeGenre));
    const unknown = Array.from({ length: 16 }, (_, i) => song(`unknown-${i}`));
    const familiar = opposite.map((track) => track.artist.name);
    const options = {
      tasteTracks: opposite.map((track) => ({ ...track, waveSeedWeight: 2 })),
      positiveTracks: [song('success', oppositeGenre)],
      learnedTracks: [song('learned', oppositeGenre)],
      recentTracks: [song('previous', oppositeGenre)],
    };
    const pool = [...opposite, ...unknown, ...matching];
    const result = sequenceWaveTracks(pool, mood, familiar, 12, options);
    assert.ok(result.filter((track) => waveMusicProfile(track).energy === direction).length >= 11);
    const resequenced = resequenceWaveQueue(result, -1, mood, familiar, new Map(), [], [], options);
    assert.equal(waveMusicProfile(resequenced[0]).energy, direction);
    assert.equal(
      sequenceWaveTracks(pool, 'default', familiar, 12, options)[0].genre,
      oppositeGenre,
    );
  });

  test(`${mood} anchors exclude unknown songs when classified matching songs exist`, () => {
    const fit = song('fit', matchingGenre);
    const seeds = [
      song('opposite', oppositeGenre),
      ...Array.from({ length: 12 }, (_, i) => song(`unknown-${i}`)),
      fit,
    ];
    assert.deepEqual(
      selectWaveMoodSeeds(seeds, mood).map((track) => track.id),
      ['fit'],
    );
  });

  test(`${mood} considers classified results before the per-artist candidate limit`, async () => {
    const artist = 'Personal Musician';
    const tracks = [
      ...Array.from({ length: 3 }, (_, i) => song(`opposite-${i}`, oppositeGenre, artist)),
      ...Array.from({ length: 3 }, (_, i) => song(`matching-${i}`, matchingGenre, artist)),
    ];
    const pool = new WaveCandidatePool({
      mood,
      familiarArtists: [artist],
      heard: [],
      excluded: [],
      disliked: [],
    });
    await fillWaveMoodCandidates({
      mood,
      seeds: [song('seed', matchingGenre, artist)],
      artists: [artist],
      hasTaste: true,
      pool,
      rotate: (names) => names,
      catalog: { both: async () => ({ data: tracks }) },
    });
    assert.equal(pool.size, 3);
    assert.ok(pool.values().every((track) => waveMusicProfile(track).energy === direction));
  });

  test(`${mood} directs metadata-free personal searches by mood without inventing classifications`, async () => {
    const artist = 'Personal Musician';
    const queries = [];
    const pool = new WaveCandidatePool({
      mood,
      familiarArtists: [artist],
      heard: [],
      excluded: [],
      disliked: [],
    });
    await fillWaveMoodCandidates({
      mood,
      seeds: [song('seed', undefined, artist)],
      artists: [artist],
      hasTaste: true,
      pool,
      rotate: (names) => names,
      catalog: {
        both: async (query) => {
          queries.push(query);
          return {
            data: [song('result-' + mood, undefined, artist), song('unrelated', matchingGenre)],
          };
        },
      },
    });
    assert.equal(queries[0], artist + (mood === 'energy' ? ' energetic' : ' chill'));
    const neutral = pool.values().find((track) => track.id === 'result-' + mood);
    assert.ok(neutral);
    assert.equal(waveMusicProfile(neutral).energy, 0);
  });
}

test('personal mood searches fall back to the artist when qualified results are empty or unrelated', async () => {
  for (const response of [
    [],
    [song('unrelated', 'Ambient')],
    [song('wrong-mood', 'Metal', 'Personal Musician')],
    [
      {
        ...song('unavailable', 'Ambient', 'Personal Musician'),
        playbackUnavailable: true,
      },
    ],
  ]) {
    const artist = 'Personal Musician';
    const queries = [];
    const pool = new WaveCandidatePool({
      mood: 'chill',
      familiarArtists: [artist],
      heard: [],
      excluded: [],
      disliked: [],
    });
    await fillWaveMoodCandidates({
      mood: 'chill',
      seeds: [song('seed', undefined, artist)],
      artists: [artist],
      hasTaste: true,
      pool,
      rotate: (names) => names,
      catalog: {
        both: async (query) => {
          queries.push(query);
          return {
            data: query === artist ? [song('fallback', undefined, artist)] : response,
          };
        },
      },
    });
    assert.equal(queries[0], artist + ' chill');
    assert.equal(queries.at(-1), artist);
    assert.equal(pool.values()[0].id, 'fallback');
  }
});

test('Mood fallback finds five distinct matching songs and represents both providers', async () => {
  for (const [mood, genre, direction] of [
    ['energy', 'Metal', 1],
    ['chill', 'Ambient', -1],
  ]) {
    const artist = 'Personal Musician';
    const pool = new WaveCandidatePool({
      mood,
      excluded: [],
      disliked: [],
      familiarArtists: [artist],
      heard: [],
    });
    const both = async (query) => {
      if (query === genre)
        return { data: Array.from({ length: 3 }, (_, i) => song('genre-' + i, genre)) };
      if (query === artist) return { data: [song('neutral', undefined, artist)] };
      return {
        data: [
          ...['soundcloud', 'youtube'].flatMap((source) =>
            Array.from({ length: 3 }, (_, i) => ({
              ...song(source + '-' + i, genre, artist),
              source,
            })),
          ),
        ],
      };
    };
    await fillWaveMoodCandidates({
      mood,
      seeds: [song('seed', undefined, artist)],
      artists: [artist],
      hasTaste: true,
      libraryGenres: [genre],
      pool,
      rotate: (names) => names,
      catalog: {
        both: (query) =>
          query !== genre && !query.startsWith(artist) ? { data: [] } : both(query),
      },
    });
    assert.equal(
      new Set(
        pool
          .values()
          .filter((track) => track.artist.name === artist)
          .map(({ source }) => source),
      ).size,
      2,
    );
    const opening = sequenceWaveTracks(pool.values(), mood, [artist], 5);
    assert.equal(opening.length, 5);
    assert.ok(opening.every((track) => waveMusicProfile(track).energy === direction));
  }
});

test('mix changes musical styles while flow follows the preceding style', () => {
  const pool = [song('jazz', 'Jazz'), song('rock', 'Rock')];
  const options = {
    recentTracks: [song('previous', 'Jazz')],
    tasteTracks: [song('jazz-taste', 'Jazz'), song('rock-taste', 'Rock')],
  };
  assert.equal(sequenceWaveTracks(pool, 'default', [], 2, options)[0].genre, 'Jazz');
  assert.equal(sequenceWaveTracks(pool, 'mix', [], 2, options)[0].genre, 'Rock');
});

test('discover keeps new artists in the opening despite stronger affinity for familiar artists', () => {
  const known = Array.from({ length: 24 }, (_, i) => song(`known-${i}`, 'Jazz'));
  const fresh = Array.from({ length: 24 }, (_, i) => song(`fresh-${i}`, 'Rock'));
  const familiar = known.map((track) => track.artist.name);
  const options = {
    tasteTracks: known.map((track) => ({ ...track, waveSeedWeight: 2 })),
    positiveTracks: [song('success', 'Jazz')],
    learnedTracks: [song('learned', 'Jazz')],
  };
  const result = sequenceWaveTracks([...known, ...fresh], 'discover', familiar, 12, options);
  assert.ok(result.filter((track) => track.genre === 'Rock').length >= 9);
  assert.equal(
    sequenceWaveTracks([...known, ...fresh], 'default', familiar, 12, options)[0].genre,
    'Jazz',
  );
});

test('Flow, Discover and Mix adapt to novelty through provider selection and worker reordering', async (t) => {
  const personal = Array.from({ length: 20 }, (_, i) => ({
    ...song('mine' + i, 'phonk'),
    waveSeedWeight: 2,
  }));
  const known = personal.map((t) => t.artist.name);
  t.mock.method(SoundCloudService, 'getRelatedTracks', async () => []);
  t.mock.method(LastFmService, 'getSimilarArtists', async () => []);
  t.mock.method(LastFmService, 'getGenreTracks', async () => []);
  t.mock.method(SoundCloudService, 'search', async (query, limit) => {
    if (!waveMusicProfile({ genre: query }).styles.size) return { data: [] };
    return {
      data: Array.from({ length: limit }, (_, i) =>
        song(query + '-' + i, query, 'New artist ' + query + ' ' + i),
      ),
    };
  });
  const shares = (rows) =>
    ['library', 'same', 'nearby'].map(
      (group) => rows.slice(0, 20).filter((t) => t.waveModeGroup === group).length,
    );
  for (const mood of ['default', 'discover', 'mix']) {
    const counts = [];
    for (const novelty of ['familiar', 'balanced', 'fresh']) {
      const result = await WaveEngine.getWaveBatch(
        mood,
        personal,
        [],
        [],
        [],
        { source: 'soundcloud', novelty },
        false,
      );
      assert.ok(result.length >= 20);
      counts.push(shares(result)[0]);
      const actual = resequenceWaveQueue(result, -1, mood, known, new Map(), [], [], {
        tasteTracks: personal,
        novelty,
        openingTracks: [],
      });
      assert.deepEqual(shares(actual), shares(result), mood + ' renderer');
      assert.ok(
        actual.every(
          (track) =>
            track.waveModeGroup !== 'same' ||
            (track.genre === 'phonk' && !known.includes(track.artist.name)),
        ),
      );
    }
    assert.ok(
      counts[0] >= counts[1] && counts[1] >= counts[2] && counts[0] > counts[2],
      mood + ' ' + counts,
    );
  }
});

test('Chill and Energy retrieve the corresponding library genres and mix saved songs with new ones', async (t) => {
  const personal = ['ambient', 'metal', 'phonk', 'pop'].flatMap((genre) =>
    Array.from({ length: 10 }, (_, i) => ({ ...song(genre + i, genre), waveSeedWeight: 2 })),
  );
  const queried = [];
  t.mock.method(SoundCloudService, 'getRelatedTracks', async () => []);
  t.mock.method(LastFmService, 'getSimilarArtists', async () => []);
  t.mock.method(LastFmService, 'getGenreTracks', async (genre) => {
    queried.push(genre);
    return [];
  });
  t.mock.method(SoundCloudService, 'search', async (query, limit) => {
    if (!['ambient', 'metal', 'phonk'].includes(query)) return { data: [song('wrong', 'pop')] };
    return { data: Array.from({ length: limit }, (_, i) => song('new-' + query + '-' + i, query)) };
  });
  for (const [mood, styles] of [
    ['chill', ['ambient']],
    ['energy', ['metal', 'phonk']],
  ]) {
    queried.length = 0;
    const batch = await WaveEngine.getWaveBatch(
      mood,
      personal,
      [],
      [],
      [],
      { source: 'soundcloud', novelty: 'balanced' },
      false,
    );
    assert.deepEqual(queried.sort(), styles);
    assert.ok(batch.length >= 20);
    assert.ok(batch.slice(0, 20).every((track) => styles.includes(track.genre)));
    assert.equal(batch.slice(0, 20).filter((t) => t.waveModeGroup === 'library').length, 6);
  }
});
test('Energy searches within the library style before unrelated high-energy genres', async (t) => {
  t.mock.method(SoundCloudService, 'getRelatedTracks', async () => []);
  t.mock.method(LastFmService, 'getSimilarArtists', async () => []);
  t.mock.method(LastFmService, 'getGenreTracks', async () => []);
  const queries = [];
  t.mock.method(SoundCloudService, 'search', async (query) => {
    queries.push(query);
    if (query.startsWith('Musician')) return { data: [] };
    return { data: Array.from({ length: 6 }, (_, i) => song(query + i, query)) };
  });
  for (const genre of ['metal', 'phonk', 'hardstyle']) {
    const target = genre;
    queries.length = 0;
    const batch = await WaveEngine.getWaveBatch(
      'energy',
      [{ ...song('mine', genre), waveSeedWeight: 2 }],
      [],
      [],
      [],
      { source: 'soundcloud', novelty: 'balanced' },
      false,
    );
    assert.ok(queries.includes(target), genre);
    assert.ok(queries.filter((q) => !q.startsWith('Musician')).every((q) => q === genre));
    assert.deepEqual(
      batch.slice(0, 5).map((track) => track.genre),
      Array(5).fill(target),
    );
  }
  queries.length = 0;
  const cold = await WaveEngine.getWaveBatch(
    'energy',
    [],
    [],
    [],
    [],
    { source: 'soundcloud', novelty: 'balanced' },
    false,
  );
  assert.equal(new Set(queries).size, 5);
  assert.ok(cold.length >= 5);
  assert.ok(queries.every((genre) => waveMusicProfile({ genre }).energy > 0));
});

test('Chill confirms track mood and never pads a short batch with uncertain tracks', async (t) => {
  const saved = [{ ...song('sc_231', 'jazz'), waveSeedWeight: 2 }];
  const results = [
    song('calm', 'lo fi'),
    song('neutral', 'jazz'),
    song('unknown'),
    song('loud', 'metal'),
    { ...song('artist', 'ambient'), waveMetadataScope: 'artist' },
  ];
  t.mock.method(SoundCloudService, 'getRelatedTracks', async () => results);
  t.mock.method(LastFmService, 'getSimilarArtists', async () => []);
  t.mock.method(LastFmService, 'getGenreTracks', async () => []);
  t.mock.method(SoundCloudService, 'search', async () => ({ data: results }));
  const batch = () =>
    WaveEngine.getWaveBatch(
      'chill',
      saved,
      [],
      [],
      [],
      { source: 'soundcloud', novelty: 'balanced' },
      false,
    );
  assert.deepEqual(
    (await batch()).map((track) => track.id),
    ['calm'],
  );
  const checked = [];
  WaveEngine.setTasteProvider({
    report: () => ({ genres: [] }),
    enrichCached: (tracks) => tracks,
    enrichCandidates: async (tracks) => tracks,
    checkEnergyTracks: async (tracks) => {
      checked.push(...tracks.map((track) => track.id));
      return tracks.map((track) => ({
        ...track,
        genre: track.id === 'artist' ? 'downtempo' : 'pop',
        waveMetadataScope: 'track',
      }));
    },
  });
  t.after(() => WaveEngine.setTasteProvider(undefined));
  assert.deepEqual((await batch()).map((track) => track.id).sort(), ['artist', 'calm']);
  assert.deepEqual(checked, ['artist', 'unknown']);
});

test('Unclassified or unrelated recordings cannot count as matching new artists', () => {
  const plan = waveModePlan('default', ['metal'], [], ['Familiar']);
  assert.equal(plan.group(song('u', undefined)), 'unknown');
  assert.equal(plan.group(song('p', 'pop')), 'outside');
  assert.equal(plan.group(song('a', 'metal', 'Familiar')), 'familiar');
  assert.equal(plan.group(song('b', 'metalcore')), 'nearby');
  assert.equal(plan.group(song('c', 'metal')), 'same');
});

test('Energy refuses neutral radio, calm edits, and artist-only guesses when a short confirmed set exists', async (t) => {
  const saved = [{ ...song('mine', 'phonk'), waveSeedWeight: 2 }];
  const results = [
    song('active', 'metalcore'),
    song('neutral', 'pop'),
    song('soft', 'ambient'),
    song('unknown'),
    { ...song('b', 'metal'), tags: ['power ballad'] },
    { ...song('a', 'metal'), waveMetadataScope: 'artist' },
  ];
  t.mock.method(SoundCloudService, 'getRelatedTracks', async () => results);
  t.mock.method(LastFmService, 'getSimilarArtists', async () => []);
  t.mock.method(LastFmService, 'getGenreTracks', async () => []);
  t.mock.method(SoundCloudService, 'search', async () => ({ data: results }));
  const batch = await WaveEngine.getWaveBatch(
    'energy',
    saved,
    [],
    [],
    [],
    { source: 'soundcloud', novelty: 'balanced' },
    false,
  );
  assert.deepEqual(batch.map((t) => t.id).sort(), ['active', 'mine']);
});
