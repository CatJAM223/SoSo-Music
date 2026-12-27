import test from 'node:test';
import assert from 'node:assert/strict';
import { WaveEngine } from '../src/desktop/main/services/waveEngine.ts';
import { YouTubeMusicService as youtube } from '../src/desktop/main/services/youtubeMusic.ts';
import { SoundCloudService as soundcloud } from '../src/desktop/main/services/soundcloud.ts';
import { LastFmService } from '../src/desktop/main/services/lastfm.ts';
import { waveModePlan } from '../src/desktop/main/services/waveModePlan.ts';
import { selectMoodRecordings } from '../src/desktop/main/services/waveMoodSelection.ts';
import { createPersonalWave } from '../src/shared/services/wavePersonal.ts';
import { validateWaveContext } from '../src/desktop/main/ipc/waveInput.ts';
import { waveExclusions } from '../src/shared/utils/waveHistoryLimits.ts';

const song = (id, genre, source = 'youtube') => ({
  id,
  source,
  genre,
  title: 'Track ' + id,
  artist: { name: 'Band ' + id },
  duration: 206,
  album: { title: 'Single' },
});

test('Energy learns a second style from recordings without a fixed transition from ambient', () => {
  for (const [target, other] of [
    ['metal', 'phonk'],
    ['phonk', 'metal'],
  ]) {
    const plan = waveModePlan('energy', ['ambient'], [song('saved', target)], []);
    assert.equal(plan.queries[0], target);
    assert.equal(plan.group(song('new', target)), 'same');
    assert.equal(plan.group(song('other', other)), 'outside');
  }
});

test('A phonk remix cannot inherit library priority from a saved ambient original', async () => {
  const saved = { ...song('sc_10', 'Ambient', 'soundcloud'), title: 'Snowfall', waveSeedWeight: 2 };
  const remix = {
    ...saved,
    id: 'sc_11',
    title: 'Snowfall (KUTE Remix)',
    genre: 'Phonk House',
    waveSeedWeight: undefined,
  };
  const plan = waveModePlan('energy', [], [saved], [saved.artist.name]);
  assert.equal(plan.group(remix), 'outside');
  const trance = song('sc_12', 'Uplifting Trance', 'soundcloud');
  const original = { ...remix, id: 'sc_13', title: 'Rising Sun' };
  assert.deepEqual(await selectMoodRecordings([remix, trance, original], plan), [trance, original]);
});

test('A sparse genre looks past page one before giving up on matching uploads', async (t) => {
  const saved = { ...song('sc_100', 'Jazz', 'soundcloud'), waveSeedWeight: 2 };
  const limits = [];
  t.mock.method(soundcloud, 'getRelatedTracks', async () => []);
  t.mock.method(soundcloud, 'search', async (query, limit) => {
    if (query !== 'jazz funk') return { data: [] };
    limits.push(limit);
    return {
      data: Array.from({ length: limit === 20 ? 2 : 8 }, (_, i) =>
        song('sc_' + (300 + i), 'Jazz Funk', 'soundcloud'),
      ),
    };
  });
  const context = { source: 'soundcloud', novelty: 'balanced', opening: true };
  const result = await WaveEngine.getWaveBatch('energy', [saved], [], [], [], context, false);
  assert.deepEqual(limits, [20, 50]);
  assert.ok(result.length >= 5);
  assert.ok(result.every((track) => track.waveModeGroup === 'same'));
});

test('A measured saved track works without any classification from the provider', async (t) => {
  const saved = { ...song('yt_measured'), waveSeedWeight: 2 };
  t.mock.method(youtube, 'search', async () => ({ data: [] }));
  t.mock.method(youtube, 'getRadioTracks', async () => []);
  const context = {
    source: 'youtube',
    novelty: 'balanced',
    measuredEnergy: [['yt_measured', 0.83]],
  };
  const run = (mood) => WaveEngine.getWaveBatch(mood, [saved], [], [], [], context, false);
  assert.deepEqual(
    (await run('energy')).map((t) => [t.id, t.waveMeasuredEnergy, t.waveModeGroup]),
    [['yt_measured', 0.83, 'library']],
  );
  assert.deepEqual(await run('chill'), []);
});
const batch = (mood, options, exclude = []) =>
  WaveEngine.getWaveBatch(
    mood,
    [],
    exclude,
    [],
    [],
    { novelty: 'balanced', source: 'youtube', ...options },
    false,
  );

for (const [mood, opposite, wrongTitle] of [
  ['energy', 'ambient', 'Slowed'],
  ['chill', 'metal', 'Nightcore'],
]) {
  test(
    mood + ' opens from targeted YouTube searches without tags and refills with fresh tracks',
    async (t) => {
      const tracks = Array.from({ length: 18 }, (_, i) => song('yt_track' + i));
      const tags = t.mock.method(LastFmService, 'getGenreTracks', async () => []);
      t.mock.method(youtube, 'search', async () => ({
        data: [
          song('yt_contradiction', opposite),
          { ...song('yt_edit'), title: wrongTitle },
          ...tracks,
        ],
      }));
      const opening = await batch(mood, { opening: true });
      assert.equal(tags.mock.callCount(), 0);
      assert.equal(opening.length, 5);
      const more = await batch(mood, { offeredTracks: opening }, waveExclusions(opening, 0, []));
      assert.ok(more.length >= 5);
      const all = [...opening, ...more];
      assert.equal(new Set(all.map((t) => t.id)).size, all.length);
      for (const t of all) {
        assert.match(t.id, /^yt_track/);
        assert.equal(t.waveModeGroup, 'unknown');
        assert.ok(!t.tags && !t.genre);
      }
    },
  );
}

test('Strong SC recordings open the queue and a screened second service participates', async (t) => {
  const rows = Array.from({ length: 25 }, (_, i) => song('sc_' + (200 + i), 'metal', 'soundcloud'));
  t.mock.method(soundcloud, 'search', async () => ({ data: rows }));
  t.mock.method(youtube, 'search', async () => ({
    data: [song('yt_a'), song('yt_b'), song('yt_c', 'ambient')],
  }));
  const picked = await batch('energy', { source: 'all' });
  assert.equal(picked[0].source, 'soundcloud');
  assert.ok(picked.some((t) => t.source === 'youtube'));
  assert.ok(!picked.some((t) => t.id === 'yt_c'));
});

test('Unknown radio tracks and contradictory verification stay out of the reserve', async () => {
  const plan = waveModePlan('chill', [], [], []);
  const tracks = [
    song('yt_radio'),
    song('yt_target'),
    song('yt_checked'),
    song('yt_conflict', 'chill energetic'),
  ];
  plan.target(tracks.slice(1));
  const selected = await selectMoodRecordings(tracks, plan, {
    checkEnergyTracks: async () => [song('yt_checked', 'metal')],
  });
  assert.deepEqual(
    selected.map((t) => t.id),
    ['yt_target'],
  );
});

test('Local analysis applies only to the measured upload and temporary playback failures expire', async () => {
  let now = 1000;
  const personal = createPersonalWave(undefined, () => now);
  const strong = song('sc_128', undefined, 'soundcloud');
  personal.measure(strong, { energy: 0.87, seconds: 18, bpm: 140 });
  personal.measure(song('yt_short'), { energy: 0.05, seconds: 3, bpm: 70 });
  const measuredEnergy = personal.measurements();
  assert.deepEqual(measuredEnergy, [['128', 0.87]]);
  validateWaveContext({ measuredEnergy, opening: true });
  for (const rows of [[['a', 1.1]], [['a', NaN]], Array(257).fill(['a', 0.4])])
    assert.throws(() => validateWaveContext({ measuredEnergy: rows }));
  const plan = waveModePlan('energy', [], [], [], measuredEnergy);
  const other = song('sc_129', undefined, 'soundcloud');
  const picked = await selectMoodRecordings([strong, other], plan);
  assert.deepEqual(
    picked.map((t) => t.id),
    [strong.id],
  );
  personal.markUnavailable(strong);
  assert.equal(personal.allowed(strong, 'energy'), false);
  assert.deepEqual(waveExclusions([], 0, [], undefined, personal.unavailableIds()), ['128']);
  now += 15 * 60 * 1000;
  assert.equal(personal.allowed(strong, 'energy'), true);
  assert.deepEqual(personal.unavailableIds(), []);
});
