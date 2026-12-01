import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseManager } from '../src/desktop/main/db/index.ts';
import { registerPlaylistHandlers } from '../src/desktop/main/ipc/playlistHandlers.ts';

test('Playlist editing validates the whole change and persists it with the original tracks', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'soso-playlist-editing-'));
  context.after(() => {
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('soso-playlist-editing-'));
    return rm(directory, { recursive: true, force: true });
  });
  const file = path.join(directory, 'library.sqlite');
  const db = new DatabaseManager(file);
  await db.init();
  const playlist = db.createPlaylist('Original', 'Перенесено из VK Музыки: https://vk.ru/playlist');
  const track = { deezer_id: 'sc_123', title: 'Song', artist: 'Artist' };
  assert.equal(db.addTrackToPlaylist(playlist.id, track), true);
  const handlers = new Map();
  registerPlaylistHandlers({ handle: (name, handler) => handlers.set(name, handler) }, db);
  const update = (id, changes) => handlers.get('db:updatePlaylist')(null, id, changes);

  const artwork = 'data:image/jpeg;base64,aW1hZ2U=';
  assert.equal(
    update(playlist.id, { name: 'Changed', cover_url: 'https://example.com/art' }),
    null,
  );
  assert.equal(update(playlist.id, { name: '  ', description: 'Do not save' }), null);
  assert.equal(update('deleted', { name: 'New' }), null);
  assert.equal(db.getPlaylists()[0].name, playlist.name);

  const edited = update(playlist.id, { name: ' Renamed &amp; trimmed ', cover_url: artwork });
  assert.equal(edited.id, playlist.id);
  assert.equal(edited.name, 'Renamed & trimmed');
  assert.equal(edited.description, playlist.description);
  assert.equal(edited.cover_url, artwork);
  assert.equal(edited.track_count, 1);
  db.saveSync(true);

  const reopened = new DatabaseManager(file);
  await reopened.init();
  assert.deepEqual(reopened.getPlaylists(), [edited]);
  assert.equal(reopened.getPlaylistTracks(playlist.id)[0].title, track.title);
  const cleared = reopened.updatePlaylist(playlist.id, { description: '', cover_url: '' });
  assert.equal(cleared.description, '');
  assert.equal(cleared.cover_url, '');
  assert.equal(cleared.name, edited.name);
  assert.equal(cleared.track_count, 1);
  reopened.saveSync(true);
});
