import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseManager } from './fixtures/library/index.ts';

test('Playlist editing persists metadata with the original tracks in the portable database', async (context) => {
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
  const update = (id, changes) => db.updatePlaylist(id, changes);

  const artwork = 'data:image/jpeg;base64,aW1hZ2U=';
  assert.equal(update('deleted', { name: 'New' }), null);
  assert.equal(db.getPlaylists()[0].name, playlist.name);

  const edited = update(playlist.id, { name: ' Renamed &amp; trimmed ', cover_url: artwork });
  assert.equal(edited.id, playlist.id);
  assert.equal(edited.name, 'Renamed & trimmed');
  assert.equal(edited.description, playlist.description);
  assert.equal(edited.cover_url, artwork);
  assert.equal(edited.track_count, 1);
  db.flushPending();
  db.getDb().close();

  const reopened = new DatabaseManager(file);
  await reopened.init();
  assert.deepEqual(reopened.getPlaylists(), [edited]);
  assert.equal(reopened.getPlaylistTracks(playlist.id)[0].title, track.title);
  const cleared = reopened.updatePlaylist(playlist.id, { description: '', cover_url: '' });
  assert.equal(cleared.description, '');
  assert.equal(cleared.cover_url, '');
  assert.equal(cleared.name, edited.name);
  assert.equal(cleared.track_count, 1);
  reopened.flushPending();
  reopened.getDb().close();
});
