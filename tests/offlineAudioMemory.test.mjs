import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineCacheService } from '../src/shared/services/offlineCacheService.ts';

test('Sequential and overlapping offline playback use native handles without buffering blobs', async (t) => {
  const original = globalThis.window;
  t.after(() => {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  });
  t.mock.method(URL, 'createObjectURL', () => assert.fail('native files do not need blob URLs'));
  const id = '12345678-1234-1234-1234-123456789012';
  const audio = 'http://127.0.0.1:4567/file/offline/' + id + '.mp3';
  const cover = 'media://offline/' + id + '.jpg';
  globalThis.window = { desktopAPI: { offlineStorage: { get: async () => ({ audio, cover }) } } };
  assert.equal(offlineCacheService.ownsUrl(audio), true);
  assert.equal(offlineCacheService.ownsUrl('blob:unrelated'), false);
  const urls = await Promise.all(
    ['sc_1', 'yt_2', 'sc_1'].map((key) => offlineCacheService.getCachedTrackUrl(key)),
  );
  assert.deepEqual(urls, [audio, audio, audio]);
  assert.equal(await offlineCacheService.getCachedCoverUrl('sc_1'), cover);
  let current = true;
  const pending = offlineCacheService.getCachedCoverUrl('sc_1', () => current);
  current = false;
  assert.equal(await pending, null);
});
