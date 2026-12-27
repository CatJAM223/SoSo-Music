import { waveMusicProfile } from '../src/shared/utils/waveMusicProfile.ts';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractCoreTitle,
  buildTrackPrintFromTrack,
  areTracksDuplicates,
} from '../src/shared/utils/trackFingerprint.ts';

import { WaveEngine } from '../src/desktop/main/services/waveEngine.ts';
import { SoundCloudService } from '../src/desktop/main/services/soundcloud.ts';
import { YouTubeMusicService } from '../src/desktop/main/services/youtubeMusic.ts';
import { matchesDislikedWaveTrack, sequenceWaveTracks } from '../src/shared/utils/waveQueue.ts';

import { LastFmService } from '../src/desktop/main/services/lastfm.ts';

// These cases exercise wave ordering/fallback with a deterministic catalog, not live Last.fm.
beforeEach((t) => {
  t.mock.method(LastFmService, 'getSimilarArtists', async () => []);
  t.mock.method(YouTubeMusicService, 'search', async () => ({ data: [] }));
});

test('The main Wave engine filters a hidden collaborator and prioritizes the explicit mix radio', async (t) => {
  const song = (id, title, name) => ({
    id: 'sc_' + id,
    title,
    artist: { name },
    source: 'soundcloud',
    duration: 180,
  });
  const seed = song(10, 'Paper Lantern', 'Birch');
  const solo = song(11, 'Winter Rain', 'Birch');
  const duet = song(12, 'Old Harbour (feat. Aster)', 'Birch');
  const soloA = song(13, 'Southern Seas', 'Aster');
  const calls = [];
  const search = t.mock.method(SoundCloudService, 'search', async () => ({
    data: [soloA, duet, solo],
  }));
  t.mock.method(SoundCloudService, 'getRelatedTracks', async (id) => {
    calls.push(id);
    return [soloA, duet, solo];
  });
  const result = await WaveEngine.getWaveBatch(
    'default',
    [song(20, 'Another Day', 'Cobalt'), seed],
    [10],
    [],
    [],
    {
      source: 'soundcloud',
      hiddenArtistKeys: ['aster'],
      mixSeedId: seed.id,
      artistFeedback: { birch: -2 },
    },
    false,
  );
  assert.equal(calls[0], seed.id);
  assert.ok(!calls.includes('sc_20'), 'The mix must exclude unrelated library radios');
  assert.equal(search.mock.callCount(), 0);
  assert.deepEqual(
    result.map((track) => track.id),
    [solo.id],
  );
});

for (const source of ['soundcloud', 'youtube']) {
  test(`Track mix uses the equivalent recording on ${source} or returns no batch`, async (t) => {
    const youtube = source === 'youtube';
    const seed = {
      id: youtube ? 'sc_100' : 'yt_original123',
      source: youtube ? 'soundcloud' : 'youtube',
      title: 'Paper Lantern',
      artist: { name: 'Birch' },
      duration: 180,
    };
    const equivalent = { ...seed, source, id: youtube ? 'yt_match123456' : 'sc_101' };
    const unrelated = {
      ...equivalent,
      id: youtube ? 'yt_other123456' : 'sc_102',
      title: 'Another Song',
    };
    const fresh = {
      ...equivalent,
      id: youtube ? 'yt_fresh123456' : 'sc_103',
      title: 'Distant Light',
      artist: { name: 'Cedar' },
    };
    const results = [unrelated, equivalent];
    const service = youtube ? YouTubeMusicService : SoundCloudService;
    t.mock.method(service, 'search', async () => ({ data: results }));
    const radio = t.mock.method(
      service,
      youtube ? 'getRadioTracks' : 'getRelatedTracks',
      async (id) => (id === equivalent.id ? [equivalent, fresh] : []),
    );
    const request = () =>
      WaveEngine.getWaveBatch('default', [seed], [], [], [], { source, mixSeedId: seed.id }, false);
    assert.deepEqual(
      (await request()).map((track) => track.id),
      [fresh.id],
    );
    assert.equal(radio.mock.calls[0].arguments[0], equivalent.id);
    const calls = radio.mock.callCount();
    results.pop();
    assert.deepEqual(await request(), []);
    assert.equal(radio.mock.callCount(), calls);
  });
}

test('Track mix refills from the selected radio even after its first candidates were heard', async (t) => {
  const track = (id, title, name) => ({
    id: `sc_${id}`,
    title,
    artist: { name },
    source: 'soundcloud',
    duration: 180,
  });
  const seed = track(400, 'Paper Lantern', 'Aster');
  const heard = track(401, 'Winter Rain', 'Birch');
  const newTrack = track(402, 'Golden Hour', 'Cedar');
  const unrelated = track(403, 'City Nights', 'Spruce');
  const queries = [];
  t.mock.method(SoundCloudService, 'getRelatedTracks', async (id) => {
    queries.push(id);
    if (id === seed.id) return [seed, heard];
    return id === heard.id ? [newTrack] : [unrelated];
  });
  const result = await WaveEngine.getWaveBatch(
    'default',
    [unrelated, seed],
    [],
    [],
    [],
    { source: 'soundcloud', mixSeedId: seed.id, recentTracks: [heard] },
    false,
  );
  assert.deepEqual(queries, [seed.id, heard.id]);
  assert.deepEqual(
    result.map((entry) => entry.id),
    [newTrack.id],
  );
});

test('Mix looks past previously offered top hits before filling each artist quota', async (t) => {
  const names = ['Cobalt', 'Lilac', 'Canyon', 'Ochre', 'Silver'];
  const titles = [
    'Golden Hour',
    'Distant Sun',
    'Open Water',
    'Cold Night',
    'Southern Wind',
    'Under Glass',
    'Porcelain',
    'Northern Lights',
    'After Dark',
    'Paper Moon',
    'City Sleeps',
    'Run Away',
    'Rising Tide',
    'Moving On',
    'Quiet Town',
    'Red Door',
  ];
  const limits = [];
  t.mock.method(SoundCloudService, 'search', async (artist, limit) => {
    limits.push(limit);
    return {
      data: titles.slice(0, limit).map((title, i) => ({
        id: `sc_${artist}_${i}`,
        artist: { name: artist },
        title,
        source: 'soundcloud',
        duration: 180,
      })),
    };
  });
  const batch = (offeredTracks) =>
    WaveEngine.getWaveBatch(
      'mix',
      [],
      [],
      names.map((name) => ({ name })),
      [],
      { source: 'soundcloud', offeredTracks },
      false,
    );
  const first = await batch([]);
  limits.length = 0;
  const second = await batch(first);
  assert.equal(first.length, 15);
  assert.equal(second.length, 15);
  assert.ok(limits.every((limit) => limit >= 16));
  assert.ok(second.every((track) => !first.some((old) => old.id === track.id)));
});

test('Single-provider discovery spends all three radio slots on that provider', async (t) => {
  t.mock.method(SoundCloudService, 'search', async () => ({ data: [] }));
  for (const source of ['soundcloud', 'youtube']) {
    const calls = [];
    const anchors = ['Cobalt', 'Ochre', 'Lilac', 'Canyon', 'Silver', 'Copper'].map((name, i) => ({
      id: i < 3 ? 'sc_' + (40 + i) : 'yt_' + String(i).repeat(11),
      source: i < 3 ? 'soundcloud' : 'youtube',
      title: 'Seed ' + name,
      artist: { name },
      duration: 180,
    }));
    const soundcloud = t.mock.method(SoundCloudService, 'getRelatedTracks', async (id) => {
      calls.push(String(id));
      return [];
    });
    const youtube = t.mock.method(YouTubeMusicService, 'getRadioTracks', async (id) => {
      calls.push(String(id));
      return [];
    });
    await WaveEngine.getWaveBatch('discover', anchors, [], [], [], { source }, false);
    assert.deepEqual(
      calls.sort(),
      anchors.filter((track) => track.source === source).map((track) => track.id),
    );
    soundcloud.mock.restore();
    youtube.mock.restore();
  }
});

test('Wave queue starts with familiar music and spaces repeated artists', () => {
  const tracks = [
    { id: 'a1', artist: { name: 'Favorite' }, source: 'soundcloud' },
    { id: 'a2', artist: { name: 'Favorite' }, source: 'soundcloud' },
    { id: 'b1', artist: { name: 'New One' }, source: 'youtube' },
    { id: 'c1', artist: { name: 'New Two' }, source: 'soundcloud' },
  ];
  const flow = sequenceWaveTracks(tracks, 'default', ['Favorite']);
  assert.equal(flow[0].id, 'a1');
  assert.notEqual(flow[1].artist.name, flow[0].artist.name);
  const discover = sequenceWaveTracks(tracks, 'discover', ['Favorite']);
  assert.notEqual(discover[0].artist.name, 'Favorite');
});

test('Wave balances familiarity with discovery and reacts to a quick skip', () => {
  const make = (id, artist) => ({
    id,
    title: `Track ${id}`,
    artist: { name: artist },
    duration: 200,
  });
  const tracks = [
    make('1', 'Known 1'),
    make('2', 'Known 2'),
    make('3', 'Known 3'),
    make('4', 'New 1'),
    make('5', 'New 2'),
    make('6', 'New 3'),
  ];
  const ordered = sequenceWaveTracks(tracks, 'default', ['Known 1', 'Known 2', 'Known 3']);
  assert.deepEqual(
    ordered.slice(0, 4).map((track) => track.artist.name),
    ['Known 1', 'Known 2', 'Known 3', 'New 1'],
  );
  const afterSkip = sequenceWaveTracks(tracks, 'default', ['Known 1', 'Known 2'], 6, {
    artistFeedback: new Map([['known 1', -3]]),
  });
  assert.notEqual(afterSkip[0].artist.name, 'Known 1');
});

test('Disliked recording is blocked across source IDs without blocking distinct variants', () => {
  const disliked = { id: 'sc_1', title: 'Favorite Song', artist: 'Artist' };
  const youtubeCopy = {
    id: 'yt_2',
    title: 'Artist - Favorite Song (Official Audio)',
    artist: { name: 'Artist' },
    duration: 205,
  };
  const remix = {
    id: 'yt_3',
    title: 'Favorite Song (Remix)',
    artist: { name: 'Artist' },
    duration: 230,
  };
  assert.equal(matchesDislikedWaveTrack(youtubeCopy, disliked), true);
  assert.equal(matchesDislikedWaveTrack(remix, disliked), false);
  assert.equal(
    matchesDislikedWaveTrack(
      {
        ...youtubeCopy,
        title: 'Different upload title',
        artist: { name: 'Different credits' },
        recordingId: 'rec:soundcloud:1',
      },
      disliked,
    ),
    true,
  );
});

test('Wave candidate search skips a disliked re-upload and continues to the next result', async (t) => {
  t.mock.method(SoundCloudService, 'search', async () => ({
    data: [
      {
        id: 'sc_reupload',
        title: 'Artist - Favorite Song (Official Audio)',
        artist: { name: 'Artist' },
        duration: 205,
        source: 'soundcloud',
      },
      {
        id: 'sc_fresh',
        title: 'Another Great Track',
        artist: { name: 'Artist' },
        duration: 205,
        source: 'soundcloud',
      },
    ],
  }));
  t.mock.method(YouTubeMusicService, 'search', async () => ({ data: [] }));
  const result = await WaveEngine.getWaveBatch(
    'mix',
    [{ id: 'seed', title: 'Seed', artist: { name: 'Artist' }, duration: 200 }],
    [],
    [],
    [{ id: 'yt_disliked', title: 'Favorite Song', artist: 'Artist' }],
  );
  assert.ok(result.some((track) => track.id === 'sc_fresh'));
  assert.ok(result.every((track) => track.id !== 'sc_reupload'));
});

test('Wave remembers only delivered tracks, leaving unused candidates for the next batch', async (t) => {
  t.mock.method(SoundCloudService, 'search', async (query) => ({
    data: Array.from({ length: 12 }, (_, index) => ({
      id: `memory_${query}_${index}`,
      title: `Melody${index}${query.replace(/\s+/g, '')}`,
      artist: { name: `Artist ${query} ${index}` },
      duration: 180,
      source: 'soundcloud',
    })),
  }));
  const first = await WaveEngine.getWaveBatch('mix');
  const second = await WaveEngine.getWaveBatch(
    'mix',
    [],
    first.map((track) => track.id),
  );
  assert.equal(first.length, 25);
  assert.ok(second.length > 0);
  assert.ok(second.every((track) => !first.some((old) => old.id === track.id)));
});

test('WaveEngine: Track Fingerprinting detects re-uploads across sources', () => {
  const t1 = { title: 'Headplate - Delicate (Official Audio)', duration: 297 };
  const t2 = { title: 'Delicate', duration: 298 };

  const p1 = buildTrackPrintFromTrack(t1);
  const p2 = buildTrackPrintFromTrack(t2);

  assert.equal(
    areTracksDuplicates(p1, p2),
    true,
    'Official Audio suffix and artist prefix should be stripped to match Delicate',
  );
});

test('WaveEngine: Track Fingerprinting distinguishes genuine variants (remixes, slowed, acoustic)', () => {
  const original = { title: 'Blinding Lights', duration: 200 };
  const remix = { title: 'Blinding Lights (Chromatics Remix)', duration: 245 };
  const slowed = { title: 'Blinding Lights (Slowed + Reverb)', duration: 240 };
  const acoustic = { title: 'Blinding Lights (Acoustic)', duration: 198 };

  const pOriginal = buildTrackPrintFromTrack(original);
  const pRemix = buildTrackPrintFromTrack(remix);
  const pSlowed = buildTrackPrintFromTrack(slowed);
  const pAcoustic = buildTrackPrintFromTrack(acoustic);

  assert.equal(
    areTracksDuplicates(pOriginal, pRemix),
    false,
    'Remix is not a duplicate of original',
  );
  assert.equal(
    areTracksDuplicates(pOriginal, pSlowed),
    false,
    'Slowed version is not a duplicate of original',
  );
  assert.equal(
    areTracksDuplicates(pOriginal, pAcoustic),
    false,
    'Acoustic version is not a duplicate of original',
  );
});

test('WaveEngine: Duration guard prevents merging different songs sharing same generic title', () => {
  // Two different songs named "Wait" by different artists with different durations
  const trackA = { title: 'Wait', duration: 213 }; // Earshot - Wait (3:33)
  const trackB = { title: 'Wait', duration: 184 }; // NF - Wait (3:04)

  const pA = buildTrackPrintFromTrack(trackA);
  const pB = buildTrackPrintFromTrack(trackB);

  // 213 - 184 = 29s diff > 8s threshold
  assert.equal(
    areTracksDuplicates(pA, pB),
    false,
    'Songs with duration delta > 8s must not be flagged as duplicates',
  );
});

test('WaveEngine: getWaveBatch handles concurrent searches and survives rejection of one provider', async (t) => {
  // Mock SC search returning tracks
  t.mock.method(SoundCloudService, 'search', async (query, limit) => {
    return {
      data: [
        {
          id: `sc_trk_${query}_1`,
          title: `${query} Hit 1`,
          duration: 180,
          source: 'soundcloud',
          artist: { name: query },
        },
        {
          id: `sc_trk_${query}_2`,
          title: `${query} Hit 2`,
          duration: 200,
          source: 'soundcloud',
          artist: { name: query },
        },
      ],
      total: 2,
    };
  });

  // Mock YT search failing with network error
  t.mock.method(YouTubeMusicService, 'search', async () => {
    throw new Error('Network timeout in YouTube');
  });

  const seeds = [
    {
      id: 'seed_1',
      title: 'Song A',
      artist: { name: 'Artist Alpha' },
      duration: 180,
      source: 'soundcloud',
    },
    {
      id: 'seed_2',
      title: 'Song B',
      artist: { name: 'Artist Beta' },
      duration: 210,
      source: 'soundcloud',
    },
  ];

  const batch = await WaveEngine.getWaveBatch('mix', seeds, ['sc_trk_Artist Alpha_1']);

  assert.ok(Array.isArray(batch));
  assert.ok(batch.length > 0, 'Batch should still be generated despite YouTube failure');
  for (const track of batch) {
    assert.ok(track.id, 'Track must have an id');
    assert.ok(track.title, 'Track must have a title');
    assert.ok(
      track.artist && (track.artist.name || typeof track.artist === 'string'),
      'Track must have artist name',
    );
    assert.ok(
      typeof track.duration === 'number' && track.duration > 0,
      'Track must have positive duration',
    );
    assert.ok(track.source, 'Track must specify source');
  }
  // Verify excluded track was filtered
  assert.ok(
    !batch.some((t) => t.id === 'sc_trk_Artist Alpha_1'),
    'Excluded track must not be present',
  );
});

test('WaveEngine: unavailable taste never triggers unrelated curated music', async (t) => {
  let emergencyQueriesCalled = 0;

  t.mock.method(SoundCloudService, 'search', async (query, limit) => {
    // If user taste artist, return empty
    if (query.includes('ObscureBand')) {
      return { data: [], total: 0 };
    }
    // Emergency fallback queries
    emergencyQueriesCalled++;
    return {
      data: [
        {
          id: `sc_fb_${query}`,
          title: `${query} Song`,
          duration: 190,
          source: 'soundcloud',
          artist: { name: query },
        },
      ],
      total: 1,
    };
  });

  t.mock.method(YouTubeMusicService, 'search', async () => {
    return { data: [], total: 0 };
  });

  const seeds = [
    {
      id: 'seed_obscure',
      title: 'Lost Tape',
      artist: { name: 'ObscureBand' },
      duration: 180,
      source: 'soundcloud',
    },
  ];

  const batch = await WaveEngine.getWaveBatch('default', seeds);

  assert.equal(
    emergencyQueriesCalled,
    0,
    'A known profile must not request unrelated curated artists',
  );
  assert.equal(batch.length, 0, 'Empty personalized results should remain empty');
  for (const track of batch) {
    assert.ok(track.id, 'Fallback track must have an id');
    assert.ok(track.title, 'Fallback track must have a title');
    assert.ok(track.artist, 'Fallback track must have an artist');
    assert.ok(track.source, 'Fallback track must have a source');
  }
});

test('WaveEngine: getWaveBatch works correctly across distinct moods (energy, chill, discover)', async (t) => {
  const queriesReceived = [];
  t.mock.method(SoundCloudService, 'search', async (query, limit) => {
    queriesReceived.push(query);
    return {
      data: [
        {
          id: `sc_mood_${query}`,
          title: `Track for ${query}`,
          duration: 180,
          source: 'soundcloud',
          artist: { name: 'Various' },
        },
      ],
      total: 1,
    };
  });
  t.mock.method(YouTubeMusicService, 'search', async () => ({ data: [], total: 0 }));

  // 1. Energy mood
  const energyBatch = await WaveEngine.getWaveBatch('energy', [], []);
  assert.ok(energyBatch.length > 0);
  for (const track of energyBatch) {
    assert.ok(track.id, 'Energy track must have an id');
    assert.ok(track.title, 'Energy track must have a title');
    assert.ok(track.artist, 'Energy track must have an artist');
  }
  assert.ok(
    queriesReceived.length &&
      queriesReceived.every((genre) => waveMusicProfile({ genre }).energy > 0),
  );

  // 2. Chill mood
  queriesReceived.length = 0;
  const chillBatch = await WaveEngine.getWaveBatch('chill', [], []);
  assert.ok(chillBatch.length > 0);
  for (const track of chillBatch) {
    assert.ok(track.id, 'Chill track must have an id');
    assert.ok(track.title, 'Chill track must have a title');
    assert.ok(track.artist, 'Chill track must have an artist');
  }
  assert.ok(
    queriesReceived.length &&
      queriesReceived.every((genre) => waveMusicProfile({ genre }).energy < 0),
  );

  // 3. Discover mood
  queriesReceived.length = 0;
  const discoverBatch = await WaveEngine.getWaveBatch(
    'discover',
    [
      {
        id: 's1',
        title: 'Indie Song',
        artist: { name: 'IndieArtist' },
        duration: 180,
        source: 'soundcloud',
      },
    ],
    [],
  );
  assert.ok(discoverBatch.length > 0);
  for (const track of discoverBatch) {
    assert.ok(track.id, 'Discover track must have an id');
    assert.ok(track.title, 'Discover track must have a title');
    assert.ok(track.artist, 'Discover track must have an artist');
  }
  assert.ok(
    queriesReceived.some((q) => q.includes('similar') || q.includes('indie') || q.includes('wave')),
  );
});

test('Wave keeps actual likes when search is unavailable and respects exclusions and heard recordings', async (t) => {
  t.mock.method(SoundCloudService, 'search', async () => ({ data: [], total: 0 }));
  t.mock.method(YouTubeMusicService, 'search', async () => ({ data: [], total: 0 }));
  const likes = Array.from({ length: 6 }, (_, i) => ({
    id: 'liked-' + i,
    title: 'Saved melody ' + i,
    artist: { name: 'Liked artist ' + i },
    duration: 200,
    source: 'soundcloud',
    waveSeedWeight: 2,
  }));
  const batch = await WaveEngine.getWaveBatch(
    'default',
    likes,
    ['liked-0'],
    [],
    [],
    { recentTracks: [likes[1]] },
    false,
  );
  assert.equal(batch.length, 4);
  assert.ok(batch.every((track) => track.waveSeedWeight === 2));
  assert.ok(!batch.some((track) => track.id === 'liked-0' || track.id === 'liked-1'));
  assert.equal((await WaveEngine.getWaveBatch('discover', likes, [], [], [], {}, false)).length, 0);
});

test('A like has identity-based priority even without provider genre metadata', () => {
  const make = (id, artist) => ({
    id,
    title: 'Distinct melody ' + id,
    artist: { name: artist },
    duration: 200,
    source: 'soundcloud',
  });
  const history = make('history', 'History artist'),
    liked = make('liked', 'Liked artist');
  const result = sequenceWaveTracks(
    [history, liked],
    'default',
    ['History artist', 'Liked artist'],
    25,
    { tasteTracks: [{ ...liked, waveSeedWeight: 2 }] },
  );
  assert.equal(result[0].id, 'liked');
  const skipped = sequenceWaveTracks(
    [history, liked],
    'default',
    ['History artist', 'Liked artist'],
    25,
    {
      tasteTracks: [{ ...liked, waveSeedWeight: 2 }],
      artistFeedback: new Map([['liked artist', -1]]),
    },
  );
  assert.equal(skipped[0].id, 'history');
});
