import test from 'node:test';
import assert from 'node:assert/strict';
import { SoundCloudService } from '../src/desktop/main/services/soundcloud.ts';
import { YouTubeMusicService } from '../src/desktop/main/services/youtubeMusic.ts';
import { YouTubeMusicTransport } from '../src/desktop/main/services/youtubeMusicTransport.ts';
import { getGenreSearchConfig } from '../src/shared/utils/genreSearch.ts';
import { getGenreArtists, loadGenreCatalog } from '../src/shared/services/genreCatalog.ts';

function dataClip(videoId, title) {
  return { id: { videoId }, snippet: { title, channelTitle: 'Artist' } };
}

function musicClip(videoId, title, type) {
  const watchEndpoint = {
    videoId,
    watchEndpointMusicSupportedConfigs: {
      watchEndpointMusicConfig: { musicVideoType: 'MUSIC_VIDEO_TYPE_' + type },
    },
  };
  return {
    musicResponsiveListItemRenderer: {
      navigationEndpoint: { watchEndpoint },
      flexColumns: [title, 'Artist'].map((text) => ({
        musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text }] } },
      })),
    },
  };
}

function mockVideoSearch(t, items, rows) {
  t.mock.method(YouTubeMusicTransport, 'fetch', async () => Response.json({ items }));
  const contents = [null, { musicShelfRenderer: { contents: rows } }];
  const tabs = [{ tabRenderer: { content: { sectionListRenderer: { contents } } } }];
  const fallback = t.mock.method(YouTubeMusicService, 'postInnertube', async () => ({
    contents: { tabbedSearchResultsRenderer: { tabs } },
  }));
  const prefetch = t.mock.method(YouTubeMusicService, 'resolveDirectVideoStream', async () => '');
  return { fallback, prefetch };
}

test('Data API skips malformed rows and live recordings without confusing Alive with live', async (t) => {
  const { fallback, prefetch } = mockVideoSearch(
    t,
    [
      null,
      dataClip('short', 'Alive (Official Video)'),
      dataClip('a'.repeat(11), 'Alive Live (Official Video)'),
      dataClip('b'.repeat(11), 'Alive (Official Video)'),
    ],
    [],
  );
  const result = await YouTubeMusicService.searchOfficialMusicVideo(
    'Artist',
    'Alive (HD)',
    'fixture',
  );
  assert.equal(result, 'b'.repeat(11));
  assert.equal(fallback.mock.callCount(), 0);
  assert.deepEqual(
    prefetch.mock.calls.map((call) => call.arguments[0]),
    [result],
  );
});

test('YouTube Music fallback skips audio and covers and ranks an official clip above uploads', async (t) => {
  const { fallback, prefetch } = mockVideoSearch(
    t,
    [dataClip('a'.repeat(11), 'Alive Cover (Official Video)')],
    [
      null,
      musicClip('b'.repeat(11), 'Alive (Official Video)', 'ATV'),
      musicClip('c'.repeat(11), 'Alive (Official Video)', 'UGC'),
      musicClip('d'.repeat(11), 'Alive (Кавер)', 'OMV'),
      musicClip('e'.repeat(11), 'Alive', 'OMV'),
    ],
  );
  const result = await YouTubeMusicService.searchOfficialMusicVideo('Artist', 'Alive', 'fixture');
  assert.equal(result, 'e'.repeat(11));
  assert.equal(fallback.mock.callCount(), 1);
  assert.deepEqual(
    prefetch.mock.calls.map((call) => call.arguments[0]),
    [result],
  );
});

test('each displayed genre has search terms, tags and artist seeds under the same stable ID', async () => {
  const { data } = await SoundCloudService.getGenres();
  assert.deepEqual(
    data.map((genre) => genre.id),
    Array.from({ length: 32 }, (_, i) => i + 1),
  );
  for (const genre of data) {
    const config = getGenreSearchConfig(genre.id);
    assert.ok(config.queries.length && config.tags.length && getGenreArtists(genre.id).length);
    assert.equal(genre.name, config.name);
    assert.match(genre.picture_big, /^https:\/\/images\.unsplash\.com\/photo-.+\?w=800/);
  }
  data[0].name = 'changed';
  assert.equal((await SoundCloudService.getGenres()).data[0].name, 'Phonk & Drift');
  assert.equal(getGenreSearchConfig('constructor'), undefined);
  assert.deepEqual(getGenreArtists('__proto__'), []);
  assert.deepEqual(await loadGenreCatalog('constructor', 'soundcloud', {}), { data: [] });
});

test('concurrent genre requests share a chart for five minutes and reject an unverified refresh', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.after(() => SoundCloudService.cache.clear());
  t.mock.method(SoundCloudService, 'getSoundCloudKey', async () => 'fixture');
  let verified = true;
  const chart = t.mock.method(SoundCloudService, 'fetchProviderJson', async () => ({
    kind: 'playlist',
    user: { id: '1319568996', permalink: 'music-charts-us', verified },
    permalink: 'hip-hop',
    tracks: [
      {
        id: 1234,
        title: 'River Walk',
        duration: 180000,
        user: { id: 123, username: 'Artist' },
        genre: 'Hip-Hop',
        streamable: true,
      },
    ],
  }));
  const search = t.mock.method(SoundCloudService, 'search', async () => ({ data: [], total: 0 }));
  const load = () => SoundCloudService.getGenreTracks(2, 1);
  const [first, second] = await Promise.all([load(), load()]);
  assert.equal(first.data[0]?.title, 'River Walk');
  assert.deepEqual(first, second);
  now += 299999;
  assert.deepEqual(await load(), first);
  assert.equal(chart.mock.callCount(), 1);
  assert.equal(search.mock.callCount(), 0);
  now++;
  verified = false;
  assert.deepEqual(await load(), { data: [] });
  assert.equal(chart.mock.callCount(), 2);
  assert.deepEqual(
    search.mock.calls.map((call) => call.arguments[0]),
    ['hip hop', 'rap'],
  );
  verified = true;
  assert.deepEqual(await load(), first);
  assert.equal(chart.mock.callCount(), 3);
});
