import { readBoundedAudioBlob } from '../src/shared/services/audioCacheService.ts';
import { stripModuleImports } from './helpers/sourceInspection.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

function cacheHarness() {
  const records = new Map(),
    metadata = new Map(),
    journal = new Map();
  let opens = 0;
  const connection = () => ({
    close() {},
    transaction(name, mode) {
      assert.ok(!mode || mode === 'readonly');
      const store = {
        cached_track_index: metadata,
        pending_file_removals: journal,
        cached_tracks: records,
      }[name];
      const read = (result) => {
        const request = { result };
        queueMicrotask(() => request.onsuccess());
        return request;
      };
      return {
        objectStore: () => ({
          get: (key) => read(store.get(key)),
          getAll: () => read([...store.values()]),
          getAllKeys: () => read([...store.keys()]),
        }),
      };
    },
  });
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
    console: { error() {}, warn() {}, info() {}, debug() {} },
    indexedDB: {
      open() {
        opens++;
        const request = {};
        queueMicrotask(() => {
          request.result = connection();
          request.onsuccess();
        });
        return request;
      },
    },
    fetch: async () => {
      throw Error('Unexpected renderer download');
    },
  });
  vm.runInContext(
    stripTypeScriptTypes(source) +
      '\nthis.service = offlineCacheService; this.subscribe = subscribeOfflineCacheChanges;',
    context,
  );
  return {
    service: context.service,
    seedLegacyFile(key, source, id) {
      const record = {
        trackId: key,
        source,
        nativeStored: true,
        nativeFileId: id,
        sizeBytes: 25000,
        blob: new Blob([]),
      };
      records.set(key, record);
      const { blob, ...meta } = record;
      metadata.set(key, { ...meta, cacheKey: key, audioKeys: [key] });
    },
    setNative: (api) => {
      context.window.desktopAPI = api;
    },
    subscribe: context.subscribe,
    records,
    metadata,
    journal,
    counts: () => ({ opens }),
  };
}

test('Tauri HLS uses one native disk download and does not retry in the renderer', async () => {
  const h = cacheHarness();
  const url = 'http://127.0.0.1:29450/stream/grant.m3u8';
  const requests = [];
  const progress = [];
  const index = new Map();
  const cancelled = [];
  let onProgress;
  h.setNative({
    onAudioDownloadProgress: (callback) => {
      onProgress = callback;
      return () => {
        onProgress = undefined;
      };
    },
    offlineStorage: {
      isMigrated: async () => true,
      begin: async (key) => key,
      download: async (stream, requestId) => {
        requests.push(stream);
        onProgress({ requestId, fraction: 0.5, receivedBytes: 12000, totalBytes: 0 });
        if (requests.length > 1) throw Error('download failed');
        return { id: 'download.aac', size: 25000 };
      },
      commit: async (ticket, metadata, id) => {
        index.set(ticket, { ...metadata, nativeFileId: id });
        return true;
      },
      cancel: async (ticket) => cancelled.push(ticket),
      list: async () => [...index.values()],
    },
  });
  assert.equal(
    await h.service.cacheTrack({ id: 'sc_hls' }, url, (value) => progress.push(value)),
    true,
  );
  assert.equal((await h.service.getAllCachedTracks())[0].nativeFileId, 'download.aac');
  assert.equal(progress[0], 0.49);
  assert.equal(await h.service.cacheTrack({ id: 'sc_failed' }, url), false);
  assert.equal(h.records.size, 0);
  assert.equal(h.counts().opens, 0);
  assert.deepEqual(cancelled, ['sc_failed']);
  assert.deepEqual(requests, [url, url]);
});

test('Tauri migrates existing IndexedDB audio bytes once and then reads the native entry', async () => {
  const h = cacheHarness();
  h.journal.set('stale.mp3', { cacheKey: 'sc_old' });
  const track = { id: 'sc_legacy', title: 'Saved before the migration' };
  const other = { id: 'sc_background', title: 'Migrated in the background' };
  let releaseBackground;
  const waiting = new Promise((resolve) => (releaseBackground = resolve));
  for (const item of [other, track]) {
    const bytes = new Uint8Array(32000);
    bytes.set([73, 68, 51]);
    h.records.set(item.id, { trackId: item.id, title: item.title, blob: new Blob([bytes]) });
    h.metadata.set(item.id, { cacheKey: item.id, audioKeys: [item.id] });
  }
  const index = new Map();
  let migrated = false;
  let uploaded = 0;
  h.setNative({
    offlineStorage: {
      isMigrated: async () => migrated,
      finishMigration: async (removals) => {
        assert.deepEqual([...removals], ['stale.mp3']);
        migrated = true;
      },
      begin: async (key, legacy) => {
        assert.equal(legacy, true);
        if (key === other.id) await waiting;
        return index.has(key) ? null : key;
      },
      append: async (ticket, part, bytes) => {
        assert.equal(part, 'audio');
        if (ticket === track.id) uploaded += bytes.byteLength;
      },
      commit: async (ticket, metadata) => {
        index.set(ticket, metadata);
        return true;
      },
      get: async (key) =>
        index.has(key) ? { audio: 'media://offline/disk.mp3', cover: null } : null,
      list: async () => [...index.values()],
    },
  });
  const allTracks = h.service.getAllCachedTracks();
  assert.equal(await h.service.getCachedTrackUrl(track.id), 'media://offline/disk.mp3');
  assert.equal(migrated, false);
  releaseBackground();
  assert.equal((await allTracks).find((entry) => entry.trackId === track.id).title, track.title);
  assert.equal(migrated, true);
  assert.equal(uploaded, 32000);
});

test('An aborted native download returns its staged file for cleanup', async () => {
  const h = cacheHarness();
  const controller = new AbortController();
  const cancelled = [];
  h.setNative({
    offlineStorage: {
      isMigrated: async () => true,
      begin: async (key) => key,
      download: async () => {
        controller.abort();
        return { id: 'staged-file', size: 25000 };
      },
      commit: async () => assert.fail('Aborted download should never commit'),
      cancel: async (...args) => cancelled.push(args),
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
  assert.deepEqual(cancelled, [['sc_fixture', 'staged-file']]);
});

test('Tauri reads compact keys and publishes only committed changes, without IndexedDB', async () => {
  const h = cacheHarness();
  const events = [];
  const files = new Map();
  let failed = true;
  const storage = {
    isMigrated: async () => true,
    keys: async () => [...files.keys()],
    begin: async (key) => key,
    download: async () => ({ id: 'staged' }),
    commit: async (key) => {
      files.set(key, { audio: 'media://offline/' + key, cover: key });
      return true;
    },
    get: async (key) => files.get(key),
    remove: async (key) => files.delete(key),
    clear: async () => {
      if (failed) throw Error('busy');
      files.clear();
      return true;
    },
  };
  h.setNative({ offlineStorage: storage });
  h.subscribe(() => events.push([...files.keys()]));
  for (const source of ['soundcloud', 'youtube'])
    assert.ok(await h.service.cacheTrack({ id: '7', source }, 'https://example.test/7'));
  assert.deepEqual(await h.service.getCachedTrackKeys(), ['sc_7', 'yt_7']);
  assert.equal(await h.service.getCachedTrackUrl('7', 'youtube'), 'media://offline/yt_7');
  assert.equal(await h.service.getCachedCoverUrl('7', () => false, 'soundcloud'), null);
  assert.equal(await h.service.clearCache(), false);
  assert.equal(events.length, 2);
  const a = h.service.beginDownload('7', 'soundcloud');
  const b = h.service.beginDownload('7', 'youtube');
  assert.ok(await h.service.removeCachedTrack('sc_7'));
  assert.equal(a.signal.aborted, true);
  assert.equal(b.signal.aborted, false);
  failed = false;
  assert.ok(await h.service.clearCache());
  assert.equal(b.signal.aborted, true);
  assert.deepEqual(events, [['sc_7'], ['sc_7', 'yt_7'], ['yt_7'], []]);
  assert.equal(h.counts().opens, 0);
});

test('Failed migration retries the original native file and never marks a partial import complete', async () => {
  const h = cacheHarness();
  h.seedLegacyFile('sc_8', 'soundcloud', 'old.mp3');
  let done = false,
    attempts = 0,
    cancels = 0;
  h.setNative({
    getOfflineAudioUrl: async (id) => 'media://offline/' + id,
    offlineStorage: {
      isMigrated: async () => done,
      finishMigration: async () => {
        done = true;
      },
      begin: async (key, legacy) => {
        assert.equal(legacy, true);
        return key;
      },
      commit: async (key, meta, id) => {
        assert.equal(id, 'old.mp3');
        assert.equal(meta.trackId, 'sc_8');
        return ++attempts === 2;
      },
      cancel: async () => {
        cancels++;
      },
      list: async () => [],
    },
  });
  await h.service.getAllCachedTracks();
  assert.equal(done, false);
  assert.equal(cancels, 1);
  await h.service.getAllCachedTracks();
  assert.equal(done, true);
  assert.equal(attempts, 2);
  assert.ok(h.records.has('sc_8'));
});
