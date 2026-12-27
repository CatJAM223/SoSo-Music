import test from 'node:test';
import assert from 'node:assert/strict';
import { BeatFeatures } from '../src/shared/compute/beatFeatures.ts';
import { createPersonalWave } from '../src/shared/services/wavePersonal.ts';
import { moveTracks, duplicateTracks } from '../src/shared/utils/playlistTools.ts';
const track = (id, artist = 'Artist') => ({
  id,
  title: 'Example song',
  artist: { name: artist },
  duration: 182,
  source: 'youtube',
  waveModeGroup: 'same',
});
const a = track('yt_one'),
  b = track('yt_two'),
  c = track('yt_three', 'Other'),
  d = track('yt_four', 'Fourth');
test('Audio features separate a sustained tone from rhythmic attacks and ignore silence', () => {
  const beats = new BeatFeatures(),
    calm = new BeatFeatures(),
    quiet = new BeatFeatures();
  const signal = new Float32Array(48000 * 12);
  for (let i = 0; i < signal.length; i++)
    signal[i] = 0.15 * Math.sin((i * 2 * Math.PI * 180) / 48000);
  calm.push(signal);
  quiet.push(new Float32Array(signal.length));
  for (let i = 0; i < signal.length; i++)
    signal[i] =
      Math.exp(-(i % 19200) / 2300) * (0.6 * Math.sin(i * 0.65) + 0.3 * Math.sin(i * 0.021));
  beats.push(signal);
  assert.equal(quiet.read(), undefined);
  assert.ok(calm.read().energy < 0.3);
  assert.equal(beats.read().bpm, 150);
  assert.ok(beats.read().energy > 0.55);
});
test('Repeated listens learn a local time preference and older favourites return within their own group', () => {
  const day = 86400000;
  let now = new Date(2026, 0, 1, 8).getTime(),
    value;
  const storage = {
    getItem: () => value,
    setItem: (_, s) => {
      value = s;
    },
  };
  const wave = createPersonalWave(storage, () => now);
  for (let i = 0; i < 2; i++) {
    wave.rate(a, 'default', 0.35);
    now += day / 2;
    wave.rate(c, 'default', 0.35);
    now += day / 2;
  }
  const restored = createPersonalWave(storage, () => now);
  assert.deepEqual(restored.rotate([c, a], 'default'), [a, c]);
  now += day / 2;
  assert.deepEqual(restored.rotate([a, c], 'default'), [c, a]);
  now += 60 * day;
  assert.deepEqual(restored.rotate([d, c], 'default'), [c, d]);
  restored.rate(c, 'default', -0.6);
  assert.deepEqual(restored.rotate([d, c], 'default'), [d, c]);
});
test('Wave controls survive a restart, stay mode-specific and expire', () => {
  let now = 1000,
    value;
  const storage = { getItem: () => value, setItem: (_, s) => (value = s) };
  const wave = createPersonalWave(storage, () => now);
  wave.toggle(a, 'energy');
  wave.hide(b, 7);
  const again = createPersonalWave(storage, () => now);
  assert.equal(again.allowed(a, 'energy'), false);
  assert.equal(again.allowed(a, 'default'), true);
  assert.equal(again.allowed(b, 'chill'), false);
  now += 7 * 86400000;
  assert.equal(again.allowed(b, 'chill'), true);
  again.toggle(a, 'energy');
  assert.equal(again.allowed(a, 'energy'), true);
});
test('Artist rotation spreads artists and repeated skips reduce priority without a ban', () => {
  let now = 10;
  const wave = createPersonalWave(undefined, () => now);
  const saved = { ...d, waveModeGroup: 'library' };
  assert.deepEqual(wave.rotate([a, b, saved, c], 'default'), [a, c, saved, b]);
  for (let i = 0; i < 3; i++) wave.rate(a, 'mix', -0.7);
  assert.equal(wave.allowed(a, 'mix'), true);
  assert.deepEqual(wave.rotate([a, c], 'mix'), [c, a]);
  assert.deepEqual(wave.rotate([a, c], 'chill'), [a, c]);
  assert.equal(wave.allowed(a, 'chill'), true);
  now += 60 * 86400000;
  assert.deepEqual(wave.rotate([a, c], 'mix'), [a, c]);
  wave.rate(a, 'mix', 1, 'like');
  assert.equal(wave.read(a).ratings.mix.skips, 0);
  wave.save(b, { features: { energy: 0.15 } });
  assert.equal(wave.allowed(b, 'energy'), false);
  assert.equal(wave.allowed(b, 'default'), true);
});
test('Wave spreads featured artists and respects both fixed neighbours of a refill', () => {
  const wave = createPersonalWave();
  const duet = track('yt_duet', 'Singer feat. Artist');
  assert.deepEqual(wave.rotate([duet, c], 'default', [a]), [c, duet]);
  const manual = { ...a, queueEntryRole: 'manual' };
  const queue = Object.freeze([d, duet, manual, c, b]);
  assert.deepEqual(wave.rotateSlots(queue, [1, 3], 'default'), [c, duet]);
  assert.deepEqual(wave.rotate([duet, c], 'default', [], [], [manual]), [c, duet]);
  const singleArtist = [a, b, duet];
  assert.deepEqual(new Set(wave.rotate(singleArtist, 'mix')), new Set(singleArtist));
});
test('Recent starts are softened across verified uploads without losing mode quotas or tracks', () => {
  const wave = createPersonalWave();
  const linked = { ...a, id: 'sc_44', source: 'soundcloud', recordingId: 'rec:youtube:one' };
  const library = { ...d, waveModeGroup: 'library' };
  wave.rate(linked, 'default', 1, 'like');
  assert.deepEqual(wave.rotate([linked, library, c], 'default', [], [a]), [c, library, linked]);
  assert.deepEqual(wave.rotate([linked], 'default', [], [a]), [linked]);
  assert.deepEqual(wave.rotate([c, linked], 'default'), [linked, c]);
  assert.deepEqual(wave.rotate([c, linked], 'chill'), [c, linked]);
});
test('A different upload of the last opening cannot jump back ahead on personal score', () => {
  const wave = createPersonalWave();
  const original = { ...a, title: 'Silver River', artist: { name: 'Northern Fields' } };
  const upload = { ...original, id: 'sc_882', source: 'soundcloud', duration: 183 };
  const fresh = { ...c, title: 'Sunrise' };
  wave.rate(upload, 'default', 3, 'like');
  assert.deepEqual(wave.rotate([fresh, upload], 'default'), [upload, fresh]);
  assert.deepEqual(wave.rotate([fresh, upload], 'default', [], [original]), [fresh, upload]);
  assert.deepEqual(wave.rotate([upload], 'default', [], [original]), [upload]);
});
test('Wave separates avoidable artist streaks at the tail while keeping fixed slots and groups', () => {
  const wave = createPersonalWave();
  const third = { ...a, id: 'yt_fifth', title: 'Fifth' };
  const songs = [a, c, d, b, third];
  const rotated = wave.rotate(songs, 'default');
  assert.deepEqual(new Set(rotated), new Set(songs));
  assert.deepEqual(
    rotated.map((item) => item.artist.name),
    ['Artist', 'Other', 'Artist', 'Fourth', 'Artist'],
  );
  const fixed = { ...d, queueEntryRole: 'manual' };
  const queue = Object.freeze([a, c, fixed, b, third]);
  assert.deepEqual(wave.rotateSlots(queue, [0, 1, 3, 4], 'default'), [a, c, b, third]);
  const library = { ...d, waveModeGroup: 'library' };
  assert.equal(wave.rotate([a, c, library, b, third], 'default')[2], library);
});
test('Wave uses measured tempo and energy or shared genre for close choices', () => {
  const wave = createPersonalWave();
  assert.deepEqual(wave.rotate([c, d], 'default', [a]), [c, d]);
  const rock = { ...d, genre: 'rock' };
  assert.deepEqual(wave.rotate([c, rock], 'default', [{ ...a, genre: 'rock' }]), [rock, c]);
  wave.measure(a, { bpm: 80, energy: 0.4, seconds: 12 });
  wave.measure(c, { bpm: 112, energy: 0.7, seconds: 36 });
  wave.measure(d, { bpm: 160, energy: 0.41, seconds: 24 });
  assert.deepEqual(wave.rotate([c, d], 'default', [a]), [d, c]);
  wave.rate(d, 'default', -1);
  assert.deepEqual(wave.rotate([c, d], 'default', [a]), [c, d]);
  assert.deepEqual(wave.rotate([c, d], 'energy', [a]), [c]);
});
test('Energy and Chill can use provider labels before analysis while Discover stays open', () => {
  const wave = createPersonalWave();
  const fast = { ...a, genre: 'hardstyle' };
  const calm = { ...c, genre: 'ambient' };
  assert.deepEqual(wave.rotate([calm, fast], 'energy'), [fast, calm]);
  assert.deepEqual(wave.rotate([fast, calm], 'chill'), [calm, fast]);
  assert.deepEqual(wave.rotate([fast, calm], 'discover', [{ ...d, genre: 'ambient' }]), [
    fast,
    calm,
  ]);
  wave.measure(fast, { seconds: 12, energy: 0.25, bpm: 80 });
  assert.deepEqual(wave.rotate([calm, fast], 'energy'), [calm]);
});
test('Passive measurements coalesce and never overwrite immediate feedback or old exclusions', () => {
  const rows = Array.from({ length: 2000 }, (_, i) => [
    'yt_old' + i,
    { features: { seconds: 12 } },
  ]);
  rows[0][1].blocked = ['mix'];
  let value = JSON.stringify(rows),
    writes = 0;
  const storage = {
    getItem: () => value,
    setItem: (_, s) => {
      value = s;
      writes++;
    },
  };
  const wave = createPersonalWave(storage);
  for (const seconds of [12, 24, 36]) wave.measure(a, { bpm: 130, seconds, energy: 0.7 });
  assert.equal(writes, 0);
  wave.flush();
  wave.flush();
  assert.equal(writes, 1);
  wave.measure(b, { bpm: 110, seconds: 24, energy: 0.5 });
  wave.toggle(b, 'energy');
  assert.equal(writes, 2);
  wave.measure(b, { bpm: 100, seconds: 12, energy: 0.4 });
  wave.flush();
  assert.equal(writes, 2);
  assert.equal(JSON.parse(value).length, 2000);
  const restored = createPersonalWave(storage);
  assert.equal(restored.read(a).features.seconds, 36);
  assert.equal(restored.read(b).features.seconds, 24);
  assert.equal(restored.allowed(b, 'energy'), false);
  assert.equal(restored.allowed(track('yt_old0'), 'mix'), false);
});
test('Linked uploads share Wave feedback after a restart without applying it to unrelated versions', () => {
  const values = new Map();
  const storage = { getItem: (k) => values.get(k), setItem: (k, v) => values.set(k, v) };
  let now = 100;
  const original = { ...a, recordingId: 'rec:youtube:one' };
  const alias = { ...original, source: 'soundcloud', id: 'sc_45' };
  const wave = createPersonalWave(storage, () => now);
  wave.hide(original, 7);
  assert.equal(wave.allowed(alias, 'default'), false);
  assert.equal(wave.allowed(b, 'default'), true);
  assert.equal(
    wave.allowed({ ...alias, id: 'sc_46', recordingId: 'rec:soundcloud:46' }, 'default'),
    true,
  );
  wave.toggle(alias, 'chill');
  for (let i = 0; i < 3; i++) wave.rate(i % 2 ? original : alias, 'energy', -1);
  const restored = createPersonalWave(storage, () => now);
  now += 7 * 86400000;
  assert.equal(restored.allowed(a, 'default'), true);
  assert.equal(restored.allowed(a, 'energy'), true);
  assert.equal(restored.read(a).ratings.energy.skips, 3);
  assert.deepEqual(restored.rotate([alias, c], 'energy'), [c, alias]);
  assert.equal(
    restored.read({ ...alias, id: 'sc_46', recordingId: 'rec:soundcloud:46' }).ratings,
    undefined,
  );
  assert.equal(restored.allowed(a, 'chill'), false);
  restored.toggle(original, 'chill');
  restored.rate(a, 'energy', 1, 'like');
  assert.equal(restored.allowed(alias, 'chill'), true);
  assert.equal(restored.allowed(alias, 'energy'), true);
  assert.equal(restored.allowed({ ...alias, id: 45, recordingId: undefined }, 'energy'), true);
  assert.equal(values.size, 1);
});
test('A rule created on the non-primary provider works on the original without a provider lookup', () => {
  const wave = createPersonalWave();
  const other = { ...a, id: 'sc_456', source: 'soundcloud', recordingId: 'rec:youtube:one' };
  wave.hide(other, 30);
  assert.equal(wave.allowed(a, 'default'), false);
  wave.hide(a, 0);
  assert.equal(wave.allowed(other, 'default'), true);
});
test('Multi-row reorder preserves relative order and rejects missing targets', () => {
  const list = [a, b, c, d],
    ids = new Set([a.id, c.id]);
  assert.deepEqual(moveTracks(list, ids, d.id), [b, d, a, c]);
  assert.equal(moveTracks(list, ids, 'missing'), list);
  assert.equal(moveTracks(list, ids, c.id), list);
});
test('Duplicate detection requires both sources and close durations', () => {
  const match = { ...a, id: 'sc_1', source: 'soundcloud', duration: 181 };
  assert.deepEqual(duplicateTracks([a, match, { ...match, id: 'sc_2', duration: 192 }, c]), [
    a,
    match,
  ]);
  assert.deepEqual(duplicateTracks([a, b]), []);
});
