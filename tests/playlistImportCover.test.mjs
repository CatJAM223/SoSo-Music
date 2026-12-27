import test from 'node:test';
import assert from 'node:assert/strict';
import { saveImportedPlaylist } from '../src/shared/services/playlistImport.ts';
import { playlistDescription } from '../src/shared/utils/playlistDescription.ts';
import { DatabaseManager } from './fixtures/library/index.ts';

const url = 'https://vk.ru/audio_playlist305328431_14';
const cover = 'https://sun9-1.userapi.com/playlist.jpg';
const dataUrl = 'data:image/jpeg;base64,aW1hZ2U=';
const playlist = { source: 'vk', url, title: 'VK songs', tracks: [], coverUrl: cover };

test('Imported cover, simple provenance and tracks persist together in SQLite', async () => {
  const db = new DatabaseManager(':memory:');
  await db.init();
  const track = {
    id: 'sc_123',
    title: 'Song',
    artist: { name: 'Artist' },
    duration: 180,
    source: 'soundcloud',
  };
  const saved = await saveImportedPlaylist(
    'Imported',
    { ...playlist, coverUrl: dataUrl },
    [{ track }],
    {
      createPlaylist: async (...args) => db.createPlaylist(...args),
      setPlaylistCover: async (...args) => db.setPlaylistCover(...args),
      addTrackToPlaylist: async (...args) => db.addTrackToPlaylist(...args),
      deletePlaylist: async (...args) => db.deletePlaylist(...args),
    },
  );
  const entry = db.getPlaylists().find((p) => p.id === saved.id);
  assert.equal(entry.cover_url, dataUrl);
  assert.equal(entry.description, 'Перенесено с VK Музыки');
  assert.equal(db.getPlaylistTracks(saved.id).length, 1);
  const removed = [];
  await assert.rejects(
    saveImportedPlaylist('Imported', { ...playlist, coverUrl: dataUrl }, [{ track }], {
      createPlaylist: async () => 'new',
      setPlaylistCover: async () => false,
      addTrackToPlaylist: async () => {
        throw new Error('Should not add');
      },
      deletePlaylist: async (id) => {
        removed.push(id);
        return true;
      },
    }),
    /обложку/,
  );
  assert.deepEqual(removed, ['new']);
});

test('Legacy generated links disappear while personal playlist descriptions remain intact', () => {
  assert.equal(playlistDescription(`Перенесено из VK Музыки: ${url}`), 'Перенесено с VK Музыки');
  assert.equal(
    playlistDescription(`Перенесено из Яндекс Музыки: https://music.yandex.ru/playlists/test`),
    'Перенесено с Яндекс Музыки',
  );
  assert.equal(playlistDescription('Мой плейлист https://vk.ru/'), 'Мой плейлист https://vk.ru/');
});
