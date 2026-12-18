import { isYouTubeItemDisabled } from '../src/shared/services/youtubeAvailability.ts';
import { offlineTrackKey } from '../src/shared/services/offlineCacheService.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

function downloadHarness(results, cancelOnStore = false, resolve) {
  const controller = new AbortController();
  const source = readFileSync(
    new URL('../src/shared/hooks/useLibraryManager.ts', import.meta.url),
    'utf8',
  );
  const start = source.indexOf('  const cacheTrackForOffline = useCallback(');
  const end = source.indexOf('  const removeOfflineCachedTrack', start);
  const requests = [];
  const progress = [];
  const context = vm.createContext({
    isYouTubeItemDisabled,
    offlineTrackKey,
    URL,
    console: { error() {} },
    useCallback: (fn) => fn,
    getOfflineDownloadProgress: () => null,
    setOfflineDownloadProgress: (_id, value) => progress.push(value),
    emitToast() {},
    detectTrackSource: () => 'youtube',
    refreshCachedTracks: async () => {},
    platformBridge: {
      getFullStreamUrl: async (_track, options) => {
        requests.push(options);
        if (resolve) return resolve(_track, options);
        return `https://rr1.googlevideo.com/videoplayback?itag=${requests.length === 1 ? 140 : 251}`;
      },
    },
    offlineCacheService: {
      beginDownload: () => ({ signal: controller.signal, finish() {} }),
      cacheTrack: async () => {
        if (cancelOnStore) controller.abort();
        return results.shift();
      },
    },
  });
  vm.runInContext(
    stripTypeScriptTypes(source.slice(start, end)) + '\nthis.download = cacheTrackForOffline;',
    context,
  );
  return { download: context.download, requests, progress };
}

test('Routine YouTube offline download reuses stream cache without closing playback network connections', async () => {
  const h = downloadHarness([true]);
  assert.equal(await h.download({ id: 'yt_sample', title: 'Sample' }), true);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].allowAccountFallback, true);
  assert.equal(h.requests[0].allowSessionRecovery, undefined);
  assert.equal(h.requests[0].forceRefresh, undefined);
  assert.equal(h.progress.at(-1), null);
});

test('Offline download can resolve the same signed recording after a failed background lookup', async (t) => {
  const { YouTubeMusicService: service } =
    await import('../src/desktop/main/services/youtubeMusic.ts');
  const { YouTubeMusicTransport: transport } =
    await import('../src/desktop/main/services/youtubeMusicTransport.ts');
  const song = {
    id: 'yt_tRAmPLYjbGg',
    title: 'Fixture',
    artist: { name: 'Test' },
    source: 'youtube',
  };
  const attempts = [];
  service.setAccountResolver(async (id, options) => {
    attempts.push([id, !!options.allowAccountFallback, !!options.allowSessionRecovery]);
    if (options.allowAccountFallback)
      return {
        url: 'https://rr1.googlevideo.com/videoplayback?itag=140',
        client: 'TVHTML5',
        deliveryVerified: true,
      };
    throw new Error('Unavailable audio', { cause: new Error('no-supported-audio') });
  });
  t.after(() => service.setAccountResolver(null));
  t.mock.method(service, 'getVisitorData', async () => '');
  t.mock.method(transport, 'postPlayer', async () =>
    Response.json({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Confirm your age' } }),
  );
  await assert.rejects(
    service.getFullStreamUrl(song, { prefetch: true }),
    /YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE/,
  );
  const h = downloadHarness([true], false, (track, options) =>
    service.getFullStreamUrl(track, options),
  );
  assert.equal(await h.download(song), true);
  assert.deepEqual(attempts, [
    ['tRAmPLYjbGg', false, false],
    ['tRAmPLYjbGg', true, false],
  ]);
  assert.equal(h.progress.at(-1), null);
});

test('A failed YouTube download still refreshes and requests an alternate format once', async () => {
  const h = downloadHarness([false, true]);
  assert.equal(await h.download({ id: 'yt_sample', title: 'Sample' }), true);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].forceRefresh, true);
  assert.equal(h.requests[1].allowAccountFallback, true);
  assert.equal(h.requests[1].allowSessionRecovery, undefined);
  assert.equal(h.requests[1].preferAlternateFormat, true);
  assert.equal(h.requests[1].excludeItag, 140);
  assert.equal(h.progress.at(-1), null);
});

test('cancelled offline operation never retries YouTube or restores deleted audio', async () => {
  const h = downloadHarness([false, true], true);
  assert.equal(await h.download({ id: 'yt_sample', title: 'Sample' }), false);
  assert.equal(h.requests.length, 1);
  assert.equal(h.progress.at(-1), null);
});
