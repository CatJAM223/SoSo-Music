import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseManager } from './fixtures/library/index.ts';
const track = {
  id: 'yt_data_safe',
  title: 'Preserved song',
  artist: { name: 'Artist' },
  album: { title: '' },
  duration: 120,
  source: 'youtube',
  preview: '',
};
function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soso-data-safety-'));
  t.connections = new Set();
  t.after(() => {
    for (const db of t.connections) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, file: path.join(root, 'library.sqlite') };
}
async function database(t, file = ':memory:') {
  const db = new DatabaseManager(file);
  db.init();
  t.connections.add(db.db);
  return db;
}
async function seeded(t, file) {
  const db = await database(t, file);
  const storedTrack = { ...track, deezer_id: track.id, artist: track.artist.name, album: '' };
  db.toggleLikeTrack(storedTrack);
  const playlist = db.createPlaylist('Library survives restart');
  db.addTrackToPlaylist(playlist.id, storedTrack);
  db.recordPlaybackSession({ sessionId: 'heard', track, playedSeconds: 31, completed: true });
  db.flushPending();
  db.db.close();
  return db;
}
function assertLibrary(db) {
  assert.equal(db.getLikedTracks()[0].title, track.title);
  assert.equal(db.getPlaylists()[0].name, 'Library survives restart');
  assert.equal(db.getPlaylists()[0].track_count, 1);
  assert.equal(db.getStatsSummary().measuredSeconds, 31);
}

test('A valid saved database restarts with likes, playlists and measured listening unchanged', async (t) => {
  const { file } = directory(t);
  await seeded(t, file);
  const reopened = await database(t, file);
  assertLibrary(reopened);
  assert.equal(reopened.getPersistenceStatus().state, 'ready');
});

test('Opening a v1 library adds missing columns and keeps the existing data', async (t) => {
  const { file } = directory(t);
  await seeded(t, file);
  const legacy = await database(t, file);
  legacy.db.run('ALTER TABLE liked_tracks DROP COLUMN album_id;');
  legacy.db.run('ALTER TABLE playlists DROP COLUMN cover_url;');
  legacy.db.run('PRAGMA user_version = 1;');
  legacy.db.close();

  const reopened = await database(t, file);
  assertLibrary(reopened);
  assert.equal(reopened.db.exec('PRAGMA user_version')[0].values[0][0], 3);
  assert.equal(reopened.getLikedTracks()[0].album_id, null);
  assert.equal(reopened.getPlaylists()[0].cover_url, null);
});
test('Quit skips a clean library and flushes the last pending change without a new revision', async (t) => {
  const { file } = directory(t);
  const db = await database(t, file);
  const before = db.getChangeRevision();
  const original = fs.statSync(file + '.bak', { bigint: true });
  db.flushPending();
  assert.equal(fs.statSync(file + '.bak', { bigint: true }).mtimeNs, original.mtimeNs);
  assert.equal(db.getChangeRevision(), before);
  db.toggleLikeTrack({ ...track, deezer_id: track.id, artist: track.artist.name, album: '' });
  const dirty = db.getChangeRevision();
  db.flushPending();
  assert.equal((await database(t, file + '.bak')).isTrackLiked(track.id), true);
  assert.equal(db.getChangeRevision(), dirty);
  assert.equal((await database(t, file)).getLikedTracks()[0].deezer_id, track.id);
});

test('Corrupt primary recovers a validated backup and preserves the exact damaged original', async (t) => {
  const { root, file } = directory(t);
  await seeded(t, file);
  const damaged = Buffer.from('broken disk contents');
  fs.writeFileSync(file, damaged);
  const reopened = await database(t, file);
  assertLibrary(reopened);
  assert.equal(reopened.getPersistenceStatus().state, 'recovered');
  const saved = fs.readdirSync(root).filter((name) => name.includes('.corrupt.'));
  assert.equal(saved.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(root, saved[0])), damaged);
  const secondRestart = await database(t, file);
  assertLibrary(secondRestart);
});

test('A missing primary recovers a valid existing backup rather than silently starting empty', async (t) => {
  const { file } = directory(t);
  await seeded(t, file);
  fs.unlinkSync(file);
  const reopened = await database(t, file);
  assertLibrary(reopened);
  assert.equal(fs.existsSync(file), true);
});

test('Corrupt database without a backup rejects initialization and never overwrites the original', async (t) => {
  const { root, file } = directory(t);
  const original = Buffer.from('do not erase');
  fs.writeFileSync(file, original);
  const db = new DatabaseManager(file);
  assert.throws(() => db.init(), /SQLite|database/i);
  assert.throws(() => db.init(), /SQLite|database/i);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readdirSync(root), ['library.sqlite']);
});

test('Truncated and header-only database files are not mistaken for a new empty library', async (t) => {
  const { root, file } = directory(t);
  for (const original of [
    Buffer.alloc(0),
    Buffer.from('SQLite format 3\0'),
    Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(500)]),
  ]) {
    fs.writeFileSync(file, original);
    const db = new DatabaseManager(file);
    assert.throws(() => db.init());
    assert.deepEqual(fs.readFileSync(file), original);
    assert.deepEqual(fs.readdirSync(root), ['library.sqlite']);
  }
});

test('Two damaged snapshots fail safely without rewriting either primary or backup', async (t) => {
  const { file } = directory(t);
  const primary = Buffer.from('primary evidence'),
    backup = Buffer.from('bad backup');
  fs.writeFileSync(file, primary);
  fs.writeFileSync(file + '.bak', backup);
  assert.throws(() => new DatabaseManager(file).init());
  assert.deepEqual(fs.readFileSync(file), primary);
  assert.deepEqual(fs.readFileSync(file + '.bak'), backup);
});

test('A real schema migration error leaves committed data untouched', async (t) => {
  const { file } = directory(t);
  await seeded(t, file);
  const old = await database(t, file);
  old.db.run(
    "DROP TABLE playback_sessions; CREATE TABLE playback_sessions(dummy TEXT); INSERT INTO playback_sessions VALUES ('keep')",
  );
  old.db.close();
  const original = fs.readFileSync(file);
  assert.throws(() => new DatabaseManager(file).init());
  assert.deepEqual(fs.readFileSync(file), original);
});

test('Failed backup rotation leaves the primary and previous backup readable and can be retried', async (t) => {
  const { file } = directory(t);
  await seeded(t, file);
  const db = await database(t, file);
  const before = fs.readFileSync(file + '.bak');
  db.createPlaylist('Latest change');
  const current = fs.readFileSync(file);
  // A directory cannot be replaced by a file during snapshot rotation.
  const obstacle = file + '.bak.2';
  if (fs.existsSync(obstacle)) fs.renameSync(obstacle, obstacle + '.previous');
  fs.mkdirSync(obstacle);
  assert.throws(() => db.flushPending());
  assert.deepEqual(fs.readFileSync(file), current);
  assert.deepEqual(fs.readFileSync(file + '.bak'), before);
  fs.rmdirSync(obstacle);
  db.flushPending();
  assert.equal((await database(t, file + '.bak')).getPlaylists().length, 2);
});

test('First open fails without creating an empty library when the parent is not a directory', (t) => {
  const { root, file } = directory(t);
  fs.writeFileSync(file, 'occupied');
  assert.throws(() => new DatabaseManager(path.join(file, 'library.sqlite')).init());
  assert.deepEqual(fs.readdirSync(root), ['library.sqlite']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'occupied');
});
