import { loadGenreCatalog } from '../src/shared/services/genreCatalog.ts';
import { selectStyles } from '../src/desktop/main/services/waveStyleSelection.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankCatalog, rankSuggestions } from '../src/shared/utils/catalogRanking.ts';
import { MusicAggregatorService as aggregate } from '../src/desktop/main/services/musicAggregator.ts';
import { SoundCloudService as sc } from '../src/desktop/main/services/soundcloud.ts';
import { YouTubeMusicService as yt } from '../src/desktop/main/services/youtubeMusic.ts';
import { LastFmService as lastfm } from '../src/desktop/main/services/lastfm.ts';

const song = (id, title, source = 'soundcloud', duration = 180, artist = 'Sample Artist') => ({
  id,
  title,
  source,
  duration,
  artist: { name: artist },
});
test('Artist pages merge true duplicates only, across scripts and recording versions', async (t) => {
  const a = [
    song('1', '夜空'),
    song('2', '桜'),
    song('3', 'Echo (Live)'),
    song('4', 'Echo'),
    song('5', 'Привет'),
    { ...song('12', 'Ocean'), playbackUnavailable: true },
  ];
  const b = [
    song('6', 'Echo', 'youtube', 182),
    song('7', '海', 'youtube'),
    song('8', 'Привет', 'youtube', 183),
    song('9', 'Echo', 'youtube', 0),
    song('10', 'Echo', 'youtube', 180, 'Another artist'),
    song('11', '夜空', 'youtube'),
    song('13', 'Ocean', 'youtube'),
  ];
  const details = (topTracks) => ({
    artist: { name: 'Sample Artist' },
    topTracks,
    albums: [],
    similarArtists: [],
  });
  for (const [service, rows] of [
    [sc, a],
    [yt, b],
  ]) {
    t.mock.method(service, 'getArtistAllTracks', async () => rows);
    t.mock.method(service, 'getArtist', async () => details(rows));
  }
  t.mock.method(lastfm, 'getArtistInfo', async () => null);
  for (const rows of [
    await aggregate.getArtistAllTracks('Sample Artist'),
    (await aggregate.getArtist('Sample Artist')).topTracks,
  ]) {
    assert.deepEqual(
      rows.map((t) => t.id),
      ['1', '2', '3', '4', '5', '13', '7', '8', '9', '10'],
    );
  }
  assert.deepEqual(await aggregate.getArtistAllTracks('Sample Artist', undefined, 'youtube'), b);
});
test('Identical catalog and autocomplete candidates adapt to different listeners while preserving exact matches', () => {
  const songs = ['A', 'B', 'C'].map((name) => song(name, 'Signal', 'youtube', 180, name));
  const rows = songs.map((track) => ({
    type: 'track',
    artist: track.artist.name,
    title: track.title,
    id: track.id,
    track,
  }));
  for (const name of ['A', 'B']) {
    const taste = { artists: [name], disliked: new Set(['C']) };
    assert.equal(rankCatalog(songs, taste, 3)[0].id, name);
    assert.equal(rankCatalog(songs, taste, 3).length, 2);
    assert.equal(rankSuggestions('sig', rows, { artists: [name, name, name] })[0].id, name);
    assert.equal(
      rankSuggestions('sig', [...rows, { type: 'artist', title: 'Sig', id: 'exact' }], taste)[0].id,
      'exact',
    );
  }
});

test('Genre expansion prioritizes a different artist for each listener, without leaking private seeds', async () => {
  const catalog = Array.from({ length: 9 }, (_, i) =>
    song('yt_' + i, 'Song ' + i, 'youtube', 210, 'Band ' + i),
  );
  for (const favorite of ['Band 5', 'Band 8']) {
    const queries = [];
    const result = await loadGenreCatalog(
      8,
      'youtube',
      {
        youtube: async (query) => {
          queries.push(query);
          return { data: catalog };
        },
      },
      {
        seeds: [
          { ...song('local', 'Private title', 'youtube', 190, favorite), waveSeedWeight: 2 },
          song('secret', 'Secret track', 'youtube', 180, 'Private artist'),
        ],
      },
    );
    assert.equal(result.data[0].artist.name, favorite);
    assert.equal(queries.length, 8);
    assert.equal(queries[3], favorite + ' alternative rock');
    assert.ok(!queries.some((q) => /Private|Secret/.test(q)));
  }
});
test('Exposure changes the cold start and reactions change style selection with the same seeds', () => {
  const choose = (seeds, bias, seen = []) =>
    selectStyles('mix', [], seeds, bias, seen, () => 0.5).ordered[0];
  const initial = choose([], []);
  assert.notEqual(choose([], [], [{ genre: initial }]), initial);
  const seeds = [{ genre: 'phonk' }, { genre: 'metal' }];
  for (const favorite of ['phonk', 'metal'])
    assert.equal(choose(seeds, [[favorite, 0.9]]), favorite);
});
test('An exact remote title can precede a partial library hit', () => {
  const local = {
    type: 'track',
    id: 'local',
    title: 'Signal Drive',
    artist: 'Band',
    track: song('local', 'Signal Drive'),
  };
  const remote = { ...local, id: 'remote', title: 'Signal', track: song('remote', 'Signal') };
  assert.equal(rankSuggestions('signal', [local, remote], {}, new Set([local]))[0], remote);
});
