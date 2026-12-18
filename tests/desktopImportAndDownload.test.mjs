import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlaylistLink } from '../src/shared/services/externalPlaylist.ts';

test('Yandex iOS liked-playlist links preserve the lk prefix without tracking parameters', () => {
  const url = 'https://music.yandex.ru/playlists/lk.94ed18e6-c1a7-4ece-9879-650d490f3515';
  assert.equal(parsePlaylistLink(url + '?ref_id=example&utm_source=mobile_ios').url, url);
});
