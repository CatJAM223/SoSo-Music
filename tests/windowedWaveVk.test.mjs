import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getWaveArtistKeys,
  getWaveArtistNames,
  matchesWaveArtist,
} from '../src/shared/utils/waveIdentity.ts';
import { isWaveMixOrPodcast } from '../src/shared/utils/waveQueue.ts';
import { transformSCTrack } from '../src/shared/services/parsers/soundCloudParser.ts';
import { WaveEngine } from '../src/desktop/main/services/waveEngine.ts';
import { SoundCloudService } from '../src/desktop/main/services/soundcloud.ts';
import { YouTubeMusicService } from '../src/desktop/main/services/youtubeMusic.ts';

const make = (id, title, artist) => ({
  id,
  title,
  artist: { name: artist },
  duration: 210,
  source: 'soundcloud',
});
test('Wave does not infer title words, numeric credits or producers as performers', () => {
  assert.deepEqual(getWaveArtistKeys(make('a', 'Strah i Trepet', 'Rasta feat. Link'), ['trepet']), [
    'rasta',
    'link',
  ]);
  assert.deepEqual(getWaveArtistKeys(make('b', 'project 666', 'tewiq, GLORYOVISION'), ['666']), [
    'tewiq',
    'gloryovision',
  ]);
  assert.deepEqual(
    getWaveArtistKeys(make('c', 'Fallen Angel (prod. greyrock)', 'TER'), ['greyrock']),
    ['ter'],
  );
  assert.deepEqual(getWaveArtistNames(make('d', 'холодное оружие w/rizza', 'Sqwore')), [
    'Sqwore',
    'rizza',
  ]);
  assert.equal(
    matchesWaveArtist(make('e', 'Nirvana - Heart-Shaped Box (piano cover)', 'Pianist'), 'Nirvana'),
    false,
  );
});

test('Wave filters Russian compilations but preserves actual remixes and normal songs', () => {
  for (const title of ['паранойя гуфи микс III', 'Phonk сборник', 'DJ Mix 2026'])
    assert.equal(isWaveMixOrPodcast({ title, duration: 459 }), true);
  for (const title of ['Song (Remix)', 'Химикс', 'Mixture'])
    assert.equal(isWaveMixOrPodcast({ title, duration: 200 }), false);
});

test('SoundCloud excludes explicitly unavailable records, retaining metadata-only records', () => {
  const base = { id: 1, title: 'Song', duration: 180000 };
  assert.equal(transformSCTrack({ ...base, streamable: false }), null);
  assert.equal(transformSCTrack({ ...base, media: { transcodings: [] } }), null);
  assert.ok(transformSCTrack(base));
});

test('Wave artist search verifies the requested artist before accepting unrelated covers', async (t) => {
  t.mock.method(SoundCloudService, 'search', async (query) => ({
    data: [
      make(`wrong_${query}`, 'Heart-Shaped Box', 'Cello player'),
      make(`good_${query}`, 'Fresh song', query),
    ],
  }));
  t.mock.method(YouTubeMusicService, 'search', async () => ({ data: [] }));
  const result = await WaveEngine.getWaveBatch(
    'default',
    [],
    [],
    [{ name: 'Cellar Band' }],
    [],
    { source: 'soundcloud' },
    false,
  );
  assert.ok(result.length > 0);
  assert.ok(result.every((track) => track.id.startsWith('good_')));
});
