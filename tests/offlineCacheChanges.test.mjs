import { readBoundedAudioBlob } from '../src/shared/services/audioCacheService.ts';
import { stripModuleImports } from './helpers/sourceInspection.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

function cacheHarness(storage) {
  const records = storage?.records ?? new Map();
  const metadata = storage?.metadata ?? new Map();
  const journal = storage?.journal ?? new Map();
  let fail = false;
  let pendingFetch;
  let opens = 0;
  let failOpen = false;
  let closes = 0;
  let metadataScans = 0;
  const connections = [];
  const connection = () => ({
    close() {
      closes++;
    },
    transaction(_stores, mode) {
      const operations = [];
      let pendingRequests = 0;
      let aborted = false;
      const tx = {
        abort() {
          aborted = true;
        },
        objectStore(name) {
          const store =
            name === 'cached_track_index'
              ? metadata
              : name === 'pending_file_removals'
                ? journal
                : records;
          const read = (fn) => {
            const request = {};
            pendingRequests++;
            queueMicrotask(() => {
              request.result = fn();
              request.onsuccess?.();
              pendingRequests--;
            });
            return request;
          };
          return {
            get: (key) => read(() => store.get(key)),
            put(record, key = record.cacheKey ?? record.trackId) {
              operations.push(() => store.set(key, record));
            },
            clear() {
              operations.push(() => store.clear());
            },
            delete(key) {
              operations.push(() => store.delete(key));
            },
            getAll() {
              if (store === metadata) metadataScans++;
              return read(() => [...store.values()]);
            },
            getAllKeys: () => read(() => [...store.keys()]),
            index: () => ({
              getAllKeys: (key) =>
                read(() =>
                  [...store].filter(([, value]) => value.cacheKey === key).map(([id]) => id),
                ),
            }),
            count: () => read(() => store.size),
          };
        },
      };
      if (mode === 'readwrite')
        setImmediate(function finish() {
          if (pendingRequests) return setImmediate(finish);
          if (fail || aborted) tx.onabort?.();
          else {
            operations.forEach((op) => op());
            tx.oncomplete?.();
          }
        });
      return tx;
    },
  });
  const bytes = new Uint8Array(32000);
  bytes.set([73, 68, 51]);
  class Reader {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then((result) => {
        this.result = result;
        this.onload?.();
      });
    }
  }
  const source = stripModuleImports(
    readFileSync(new URL('../src/shared/services/offlineCacheService.ts', import.meta.url), 'utf8'),
  ).replace(/^export /gm, '');
  const context = vm.createContext({
    AbortController,
    AbortSignal,
    readBoundedAudioBlob,
    crypto,
    Blob,
    Response,
    URL,
    FileReader: Reader,
    window: {},
    queueMicrotask,
    console: { error() {}, warn() {}, info() {} },
    indexedDB: {
      open() {
        opens++;
        const request = {};
        queueMicrotask(() => {
          if (failOpen) {
            request.error = Error('simulated open error');
            request.onerror();
            return;
          }
          request.result = connection();
          connections.push(request.result);
          request.onsuccess();
        });
        return request;
      },
    },
    fetch: async () => {
      if (pendingFetch) await pendingFetch;
      return new Response(bytes, {
        headers: { 'content-type': 'audio/mpeg', 'content-length': String(bytes.length) },
      });
    },
  });
  vm.runInContext(
    stripTypeScriptTypes(source) +
      '\nthis.service = offlineCacheService; this.subscribe = subscribeOfflineCacheChanges;',
    context,
  );
  return {
    service: context.service,
    setNative: (api) => {
      context.window.electronAPI = api;
    },
    subscribe: context.subscribe,
    records,
    metadata,
    journal,
    connections,
    counts: () => ({ opens, closes, metadataScans }),
    failOpen: (value) => {
      failOpen = value;
    },
    fail: (value) => {
      fail = value;
    },
    delay: (promise) => {
      pendingFetch = promise;
    },
  };
}

test('Offline mutations notify only after both audio and metadata changes have committed', async () => {
  const h = cacheHarness();
  const snapshots = [];
  const unsubscribe = h.subscribe(() => snapshots.push([h.records.size, h.metadata.size]));
  const track = { id: 'sc_fixture', title: 'Fixture', artist: { name: 'Artist' } };
  assert.equal(await h.service.cacheTrack(track, 'https://cf-media.sndcdn.com/a.mp3'), true);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0][0], 1);
  assert.ok(snapshots[0][1] > 0);
  assert.equal(await h.service.removeCachedTrack(track.id), true);
  assert.deepEqual(snapshots[1], [0, 0]);
  await h.service.cacheTrack(track, 'https://cf-media.sndcdn.com/a.mp3');
  assert.equal(await h.service.clearCache(), true);
  assert.deepEqual(snapshots.at(-1), [0, 0]);
  unsubscribe();
  const count = snapshots.length;
  await h.service.clearCache();
  assert.equal(snapshots.length, count);
});

test('Failed clearing leaves records intact and does not announce successful removal', async () => {
  const h = cacheHarness();
  await h.service.cacheTrack({ id: 'sc_fixture' }, 'https://cf-media.sndcdn.com/a.mp3');
  let notices = 0;
  h.subscribe(() => notices++);
  h.fail(true);
  assert.equal(await h.service.clearCache(), false);
  assert.equal(notices, 0);
  assert.equal(h.records.size, 1);
  assert.ok(h.metadata.size > 0);
});

test('A download that was already running cannot restore tracks after cache clearing', async () => {
  const h = cacheHarness();
  let release;
  h.delay(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const pending = h.service.cacheTrack({ id: 'sc_inflight' }, 'https://cf-media.sndcdn.com/a.mp3');
  assert.equal(await h.service.clearCache(), true);
  release();
  assert.equal(await pending, false);
  assert.equal(h.records.size, 0);
  assert.equal(h.metadata.size, 0);
});

test('clearing and removing same-provider aliases abort the entire download operation', async () => {
  const h = cacheHarness();
  const first = h.service.beginDownload('yt_123');
  const other = h.service.beginDownload('sc_123');
  await h.service.removeCachedTrack('123', 'youtube');
  assert.equal(first.signal.aborted, true);
  assert.equal(other.signal.aborted, false);
  first.finish();
  const second = h.service.beginDownload('yt_456');
  await h.service.clearCache();
  assert.equal(second.signal.aborted, true);
  assert.equal(other.signal.aborted, true);
  second.finish();
  other.finish();
});

test('native file cache commits metadata and resolves local audio without storing the full blob', async () => {
  const h = cacheHarness();
  const id = '12345678-1234-1234-1234-123456789abc.mp4';
  const removed = [];
  h.setNative({
    downloadAudioFile: async () => ({ id, size: 25000 }),
    getOfflineAudioUrl: async () => 'media://offline/' + id,
    removeOfflineAudio: async (file) => {
      removed.push(file);
    },
  });
  assert.equal(
    await h.service.cacheTrack(
      { id: 'yt_native', title: 'Disk' },
      'https://rr1.googlevideo.com/audio',
    ),
    true,
  );
  const record = [...h.records.values()][0];
  assert.equal(record.blob.size, 0);
  assert.equal(record.nativeFileId, id);
  assert.equal(await h.service.getCachedTrackUrl('yt_native'), 'media://offline/' + id);
  assert.equal(await h.service.removeCachedTrack('native', 'youtube'), true);
  assert.deepEqual(removed, [id]);
  assert.equal(h.counts().metadataScans, 0);
});

test('Provider IDs collide neither in the list nor in offline audio reads and removals', async () => {
  const h = cacheHarness();
  const tests = [
    ['42', 'soundcloud'],
    ['42', 'youtube'],
  ];
  const scFile = 'sc-file',
    ytFile = 'yt-file';
  const files = [scFile, ytFile],
    removed = [];
  h.setNative({
    downloadAudioFile: async () => ({ id: files.shift(), size: 25000 }),
    getOfflineAudioUrl: async (id) => 'media://offline/' + id,
    removeOfflineAudio: async (id) => removed.push(id),
  });
  for (const [id, source] of tests) {
    assert.equal(await h.service.cacheTrack({ id, source }, 'https://example.test/audio'), true);
  }
  assert.equal(await h.service.getCachedTrackUrl('sc_42'), 'media://offline/' + scFile);
  assert.equal(await h.service.getCachedTrackUrl('42', 'youtube'), 'media://offline/' + ytFile);
  assert.equal(await h.service.isTrackCached('dz_42'), false);
  assert.deepEqual(
    Array.from(await h.service.getAllCachedTracks(), ({ trackId }) => trackId),
    ['sc_42', 'yt_42'],
  );
  assert.equal(await h.service.removeCachedTrack('42', 'soundcloud'), true);
  assert.deepEqual(removed, [scFile]);
  assert.equal(await h.service.isTrackCached('yt_42'), true);
});

test('Concurrent IndexedDB users share an opening and can reopen after an error or upgrade', async () => {
  const h = cacheHarness();
  h.failOpen(true);
  await Promise.all([h.service.isTrackCached('1'), h.service.isTrackCached('2')]);
  assert.equal(h.counts().opens, 1);
  h.failOpen(false);
  await Promise.all([h.service.isTrackCached('1'), h.service.isTrackCached('2')]);
  assert.equal(h.counts().opens, 2);
  const first = h.connections[0];
  first.onversionchange();
  await h.service.isTrackCached('2');
  assert.equal(h.counts().opens, 3);
  assert.equal(h.counts().closes, 1);
  first.onclose();
  await h.service.isTrackCached('3');
  assert.equal(h.counts().opens, 3);
});

test('A failed native removal is reported and retried after reopening the cache', async () => {
  const h = cacheHarness();
  h.setNative({
    downloadAudioFile: async () => ({ id: 'locked-file', size: 25000 }),
    removeOfflineAudio: async () => {
      throw Error('file locked');
    },
  });
  await h.service.cacheTrack({ id: 'sc_fixture' }, 'https://example.test/audio');
  assert.equal(await h.service.removeCachedTrack('sc_fixture'), false);
  assert.equal(h.records.size, 0);
  assert.deepEqual([...h.journal.keys()], ['locked-file']);
  const restarted = cacheHarness(h);
  const removed = [];
  restarted.setNative({ removeOfflineAudio: async (id) => removed.push(id) });
  await restarted.service.isTrackCached('sc_fixture');
  await new Promise(setImmediate);
  assert.deepEqual(removed, ['locked-file']);
  assert.equal(h.journal.size, 0);
});

test('Concurrent removal of the same track waits for the existing file operation', async () => {
  const h = cacheHarness();
  const started = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  let removals = 0;
  h.setNative({
    downloadAudioFile: async () => ({ id: 'locked-file', size: 25000 }),
    removeOfflineAudio: async () => {
      removals++;
      started.resolve();
      await blocked.promise;
      throw Error('file locked');
    },
  });
  await h.service.cacheTrack({ id: 'yt_fixture' }, 'https://example.test/audio');
  const first = h.service.removeCachedTrack('yt_fixture');
  await started.promise;
  let settled = false;
  const second = h.service.removeCachedTrack('fixture', 'youtube').finally(() => {
    settled = true;
  });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(settled, false);
  blocked.resolve();
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(removals, 1);
});

test('An aborted download with a locked native file records the pending cleanup', async () => {
  const h = cacheHarness();
  const controller = new AbortController();
  h.setNative({
    downloadAudioFile: async () => {
      controller.abort();
      return { id: 'locked-file', size: 25000 };
    },
    removeOfflineAudio: async () => {
      throw Error('file locked');
    },
  });
  assert.equal(
    await h.service.cacheTrack(
      { id: 'sc_fixture' },
      'https://example.test/audio',
      undefined,
      controller.signal,
    ),
    false,
  );
  assert.equal(h.records.size, 0);
  assert.equal(h.journal.get('locked-file').cacheKey, 'sc_fixture');
});
