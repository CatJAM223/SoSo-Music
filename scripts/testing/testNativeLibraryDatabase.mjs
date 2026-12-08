import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseManager } from '../../src/desktop/main/db/index.ts';
import { loadNativeLibrary } from '../../src/desktop/main/db/nativeLibrary.ts';
import { initializeRustCompute } from '../../src/shared/compute/rustCore.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const native = loadNativeLibrary(
  path.resolve(root, process.env.SOSO_TEST_NATIVE_RUNTIME || 'build/tauri/runtime'),
);
assert.equal(
  await initializeRustCompute(await fs.readFile(path.join(root, 'public/compute/soso-core.wasm'))),
  true,
);

test('Tauri reopens a legacy library, sees committed changes on disk, and recovers from its backup', async () => {
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch, { recursive: true });
  const profile = await fs.mkdtemp(path.join(scratch, 'native-sqlite-'));
  const filename = path.join(profile, 'soso_music.sqlite');
  const oldTrack = {
    deezer_id: 'sc_41234567890',
    title: 'Старая запись',
    artist: 'Исполнитель',
    duration: 120,
  };
  const newTrack = {
    deezer_id: 'yt_Qz4AXDLfR0A',
    title: 'Новая запись',
    artist: 'Исполнитель',
    duration: 90,
  };

  let library = new DatabaseManager(filename);
  await library.init();
  library.toggleLikeTrack(oldTrack);
  const playlist = library.createPlaylist('Старый плейлист');
  library.addTrackToPlaylist(playlist.id, oldTrack);
  library
    .getDb()
    .run('UPDATE playlists SET name = ? WHERE id = ?', ['Ïðèâåò &amp; 123', playlist.id]);
  library.addListeningHistory({ ...oldTrack, track_id: oldTrack.deezer_id });
  const search = { kind: 'playlists', query: 'привет & 123' };
  assert.equal(library.getLibraryPage(search).items.length, 1);
  const original = library.exportData();
  await library.flushPending();
  library.getDb().close();

  library = new DatabaseManager(filename, native);
  await library.init();
  assert.equal(library.getPersistenceStatus().state, 'ready');
  assert.deepEqual(library.exportData().stats, original.stats);
  assert.equal(library.getLibraryPage(search).items.length, 1);
  assert.equal(library.getListeningHistory()[0].title, oldTrack.title);

  library.toggleLikeTrack(newTrack);
  library.addTrackToPlaylist(playlist.id, newTrack);
  library.addListeningHistory({ ...newTrack, track_id: newTrack.deezer_id });
  library.recordScrobble({ track: { ...newTrack, id: newTrack.deezer_id }, completed: true });
  assert.ok(library.getScrobbledTopArtists().length);
  const readonly = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(readonly.prepare('SELECT COUNT(*) AS n FROM liked_tracks').get().n, 2);
    assert.equal(
      readonly
        .prepare('SELECT COUNT(*) AS n FROM playlist_tracks WHERE playlist_id=?')
        .get(playlist.id).n,
      2,
    );
  } finally {
    readonly.close();
  }
  await library.flushPending();
  library.getDb().close();

  library = new DatabaseManager(filename, native);
  await library.init();
  assert.equal(library.getLikedTracks().length, 2);
  assert.equal(library.getPlaylistTracks(playlist.id).length, 2);
  assert.equal(library.getListeningHistory().length, 2);
  await library.flushPending();
  library.getDb().close();

  const damaged = 'test fixture for a damaged primary library';
  await fs.writeFile(filename, damaged);
  library = new DatabaseManager(filename, native);
  await library.init();
  assert.equal(library.getPersistenceStatus().state, 'recovered');
  assert.equal(library.isTrackLiked(newTrack.deezer_id), true);
  assert.equal(library.getPlaylistTracks(playlist.id).length, 2);
  const kept = (await fs.readdir(profile)).find((name) =>
    name.startsWith('soso_music.sqlite.corrupt.'),
  );
  assert.ok(kept);
  assert.equal(await fs.readFile(path.join(profile, kept), 'utf8'), damaged);
  await library.flushPending();
  library.getDb().close();
});

test('Rust connections preserve bindings and roll back failed library imports', async () => {
  const library = new DatabaseManager(':memory:', native);
  await library.init();
  try {
    const database = library.getDb();
    const statement = database.prepare(
      'SELECT :value AS item UNION ALL SELECT 1 UNION ALL SELECT 2',
    );
    try {
      statement.bind({ ':value': new Uint8Array([0, 27, 255]) });
      assert.equal(statement.step(), true);
      assert.deepEqual(statement.getAsObject(), { item: new Uint8Array([0, 27, 255]) });
      assert.equal(statement.step(), true);
      assert.deepEqual(statement.get(), [1]);
      assert.equal(statement.step(), true);
      assert.deepEqual(statement.get(), [2]);
      assert.equal(statement.step(), false);
    } finally {
      statement.free();
    }
    const invalid = { data: { playlists: [{ id: 'temporary', name: 'Temporary' }, null] } };
    assert.equal(library.importData(invalid).success, false);
    assert.equal(library.getPlaylists().length, 0);
    assert.equal(
      library.importData({ data: { playlists: [{ id: 'valid', name: 'Valid' }] } }).success,
      true,
    );
    assert.equal(library.getPlaylists().length, 1);
  } finally {
    library.getDb().close();
  }
});
