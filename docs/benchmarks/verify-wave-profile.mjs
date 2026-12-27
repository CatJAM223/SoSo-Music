import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseManager } from '../../tests/fixtures/library/index.ts';
import { registerWaveHandlers } from '../../src/desktop/main/ipc/waveHandlers.ts';
import { MusicAggregatorService } from '../../src/desktop/main/services/musicAggregator.ts';
import { waveTasteSnapshot } from '../../src/desktop/main/services/waveTasteSnapshot.ts';
import { tasteHistoryScoreSql } from '../../src/desktop/main/services/tastePolicyStore.ts';
import { fixture, track, waveHarness, dir, loadFixture } from './wave-fixtures.mjs';

const { managerHarness, readers } = await loadFixture(
  'playerStateConsistency',
  [
    ['import ', 'const deferred ='],
    ['const cacheSource =', 'for (const [field, setter'],
    ['function managerHarness(', "test('"],
  ],
  'managerHarness, readers',
);

const runtime = path.resolve('build/tauri/runtime');
const open = async (name) => {
  const db = new DatabaseManager(path.resolve(dir, name + '.sqlite'));
  await db.init();
  return db;
};
const close = async (db) => {
  await db.flushPending();
  db.getDb().close();
};
const ids = (tracks) => tracks.map((item) => item.id);
const original = MusicAggregatorService.getWaveBatch;
// Capture the inputs to candidate generation and ranking without calling a provider.
async function batch(db, previous, mood, provided = [], learnedTracks = []) {
  const handlers = new Map();
  registerWaveHandlers({ handle: (key, fn) => handlers.set(key, fn) }, db);
  let observed;
  MusicAggregatorService.getWaveBatch = async (_, seeds, excluded, artists, dislikes, context) => {
    observed = {
      seeds: ids(seeds),
      tasteTracks: ids(context.tasteTracks),
      artists: artists.map((a) => a.name),
      learned: ids(context.learnedTracks),
      excluded,
    };
    return [];
  };
  try {
    await handlers.get('music:getWaveBatch')(
      { sender: new EventEmitter() },
      mood,
      provided,
      [],
      {
        tasteRevision: previous.revision,
        tasteTracks: previous.waveSeeds,
        learnedTracks,
      },
      'profile-' + mood,
    );
    assert.ok(observed);
    return observed;
  } finally {
    MusicAggregatorService.getWaveBatch = original;
  }
}

const results = { dislikes: [], profiles: [] };
for (const seconds of [5, 31, 96, 115]) {
  let now = 0;
  const name = 'dislike-' + seconds;
  const db = await open(name);
  const w = waveHarness([[track(name)]]);
  await w.api.startWave('default');
  const song = w.queueRef.current[0];
  const f = fixture({ queue: [song, track('other')], realCrossfade: true, now: () => now });
  f.props.isScrobblingRef.current = true;
  f.props.waveMoodRef.current = 'default';
  f.props.recordWavePlayback = w.api.recordWavePlayback;
  f.h.render(f.props);
  await f.h.api().playTrack(song, undefined, true);
  await f.h.flush();
  now = seconds * 1000;
  f.audio.currentTime = seconds;
  f.audio.dispatchEvent(new Event('timeupdate'));
  const persist = () => {
    for (const update of f.statistics.splice(0))
      if (update.track.id === song.id) db.recordPlaybackSession(update);
  };
  persist();
  const previous = waveTasteSnapshot(db);
  const manager = managerHarness({
    ...readers(),
    dislikeTrack: async (item) => db.dislikeTrack(item),
  });
  let transition;
  manager.render({
    currentTrackRef: f.h.api().currentTrackRef,
    onDislike: w.api.handleWaveDislike,
    nextTrack: (reason) => {
      transition = f.h.api().nextTrack(reason);
    },
  });
  await manager.flush();
  assert.ok(await manager.api().dislikeTrack(song));
  assert.ok(transition);
  await transition;
  await f.h.flush();
  manager.unmount();
  persist();
  const [played, skipped, completed, neutral, score] = db
    .getDb()
    .exec(
      'SELECT p.played_seconds, p.skipped, p.completed, p.taste_neutral, ' +
        tasteHistoryScoreSql('s') +
        ' FROM track_scrobbles s JOIN playback_sessions p ON s.track_id=p.track_id WHERE s.track_id=?',
      [song.id],
    )[0].values[0];
  assert.equal(played, seconds);
  const refill = await batch(db, previous, 'default');
  await close(db);
  const reopened = await open(name);
  const afterRestart = await batch(reopened, waveTasteSnapshot(reopened), 'discover');
  results.dislikes.push({ seconds, skipped, completed, neutral, score, refill, afterRestart });
  assert.deepEqual([skipped, completed, neutral, score], [0, 0, 1, 0]);
  for (const stage of [refill, afterRestart]) {
    assert.deepEqual(stage.excluded, [song.id]);
    assert.deepEqual([stage.seeds, stage.tasteTracks, stage.artists], [[], [], []]);
  }
  await close(reopened);
  w.unmount();
  f.h.unmount();
}

const db = await open('profiles');
const song = track('silver');
const previous = waveTasteSnapshot(db);
db.addListeningHistory({
  track_id: song.id,
  title: song.title,
  artist: song.artist.name,
  duration: song.duration,
  source: song.source,
});
db.recordPlaybackSession({ sessionId: 'one', track: song, playedSeconds: 96, completed: true });
const positive = waveTasteSnapshot(db);
results.duration = {
  playedTrack: song.duration,
  history: db.getListeningHistory()[0].duration,
  seed: positive.waveSeeds[0].duration,
};
for (const mood of ['default', 'discover', 'favorites']) {
  results.profiles.push({ mood, state: 'completed', ...(await batch(db, previous, mood)) });
}
assert.ok(db.dislikeTrack(song));
for (const mood of ['default', 'discover', 'favorites']) {
  results.profiles.push({
    mood,
    state: 'disliked',
    ...(await batch(db, positive, mood, [song], [song])),
  });
}
assert.ok(db.undislikeTrack(song.id));
results.restored = await batch(db, positive, 'default');
assert.equal(results.duration.seed, song.duration);
for (const stage of results.profiles) {
  const blocked = stage.state === 'disliked';
  const expected = blocked ? [] : [song.id];
  assert.deepEqual(stage.seeds, expected);
  assert.deepEqual(stage.tasteTracks, expected);
  assert.deepEqual(stage.artists, blocked ? [] : [song.artist.name]);
  assert.deepEqual(stage.learned, []);
}
assert.deepEqual(results.restored.seeds, [song.id]);
assert.deepEqual(results.restored.artists, [song.artist.name]);
await close(db);
// Exercise the compiled desktop service against a separate writable connection.
const writer = await open('soso_music');
const worker = spawn(
  path.join(runtime, process.platform === 'win32' ? 'node.exe' : 'node'),
  [path.join(runtime, 'services.cjs'), path.resolve(dir), runtime],
  { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, timeout: 15000 },
);
const exited = once(worker, 'close');
const packets = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
async function receive(matches) {
  for (let line = await packets.next(); !line.done; line = await packets.next()) {
    const packet = JSON.parse(line.value);
    assert.equal(packet.error, undefined);
    if (matches(packet)) return packet;
  }
  assert.fail('Desktop service exited before responding');
}
const send = (data) => worker.stdin.write(JSON.stringify(data) + '\n');
const samples = [];
async function profile(tasteChanged, expected) {
  const id = samples.length + 1;
  if (id > 1) send({ notice: 'library:changed', tasteChanged });
  send({ id, owner: 'main', channel: 'tastePolicy:profile', args: [false, true], missing: [] });
  const { result } = await receive((packet) => packet.id === id);
  const observed = { tracks: ids(result.waveSeeds), artists: result.familiarNames };
  assert.deepEqual(
    observed,
    expected ? { tracks: [song.id], artists: [song.artist.name] } : { tracks: [], artists: [] },
  );
  samples.push(observed);
}
try {
  await receive((packet) => packet.ready);
  await profile(false, false);
  const progress = { sessionId: 'live', track: song, playedSeconds: 31 };
  writer.recordPlaybackSession(progress);
  await profile(false, true);
  writer.recordPlaybackSession({ ...progress, tasteNeutral: true });
  await profile(false, false);
  writer.recordPlaybackSession({
    ...progress,
    sessionId: 'completed',
    playedSeconds: 100,
    completed: true,
  });
  await profile(false, true);
  assert.ok(writer.dislikeTrack(song));
  await profile(true, false);
  assert.ok(writer.undislikeTrack(song.id));
  await profile(true, true);
  results.desktop = samples;
} finally {
  worker.stdin.end();
  await exited;
  await close(writer);
}
fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify(results, null, 2) + '\n');
console.log(JSON.stringify(results));
console.log(dir);
