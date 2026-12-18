import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseManager } from './fixtures/library/index.ts';

test('Playlist cover survives SQLite export and import', async () => {
  const source = new DatabaseManager(':memory:');
  await source.init();
  const playlist = source.createPlaylist('Road Trip');
  const cover = 'data:image/jpeg;base64,ZmFrZQ==';
  assert.equal(source.setPlaylistCover(playlist.id, cover), true);
  const backup = source.exportData();
  assert.equal(backup.payload.data.playlists[0].cover_url, cover);
  const target = new DatabaseManager(':memory:');
  await target.init();
  assert.equal(target.importData(backup.payload).success, true);
  assert.equal(target.getPlaylists()[0].cover_url, cover);
});
