import test from 'node:test';
import assert from 'node:assert/strict';
import { hookRuntime } from './helpers/hookRuntime.mjs';
import { createDesktopApi } from '../src/shared/bridge/desktopApi.ts';
import { ShuffleCycle } from '../src/shared/utils/shuffleCycle.ts';
import * as queueEntries from '../src/shared/utils/queueEntry.ts';
import { DatabaseManager } from './fixtures/library/index.ts';
import { matchesDislikedWaveTrack } from '../src/shared/utils/waveQueue.ts';
import { recordingKey } from '../src/shared/types/musicDomain.ts';
import { offlineTrackKey } from '../src/shared/services/offlineCacheService.ts';

const deferred = () => {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
};
const track = (id) => ({
  id,
  title: id,
  artist: { name: 'Artist' },
  album: { title: 'Album' },
  duration: 100,
});
function queueHarness() {
  const h = hookRuntime(new URL('../src/shared/hooks/useQueueManager.ts', import.meta.url), {
    '../utils/shuffleCycle': { ShuffleCycle },
    '../utils/queueEntry': queueEntries,
  });
  const api = h.render();
  api.setQueue(['a', 'b', 'c', 'd'].map(track));
  api.setQueueIndex(2);
  h.render();
  return h;
}

test('Queue insertion before the playing track preserves its position and successor', () => {
  const h = queueHarness();
  h.api().insertIntoQueue(track('new'), 0);
  const api = h.render();
  assert.equal(api.queue[api.queueIndex].id, 'c');
  assert.equal(api.queue[api.queueIndex + 1].id, 'd');
});

test('Removing an earlier item and then the playing item preserves its original successor', () => {
  const h = queueHarness(),
    api = h.api();
  api.removeFromQueue(0);
  api.removeFromQueue(1);
  assert.equal(api.queueRef.current[api.queueIndexRef.current]?.id, 'b');
  // Removing the playing item leaves its predecessor as the cursor; next is d.
  const result = h.render();
  assert.equal(result.queueIndex, 0);
  assert.equal(result.queue[result.queueIndex + 1].id, 'd');
});

test('Removing two earlier items in the same event cannot move the cursor below the playing item', () => {
  const h = queueHarness(),
    api = h.api();
  api.removeFromQueue(0);
  api.removeFromQueue(0);
  assert.equal(api.queueIndexRef.current, 0);
  assert.equal(h.render().queue[0].id, 'c');
});

test('Queue rejects invalid removal and insertion indices without corrupting the cursor', () => {
  const h = queueHarness(),
    api = h.api();
  api.removeFromQueue(-1);
  api.removeFromQueue(0.5);
  api.removeFromQueue(99);
  assert.equal(h.render().queueIndex, 2);
  api.insertIntoQueue(track('new'), 0.5);
  assert.equal(h.render().queue.at(-1).id, 'new');
  assert.equal(h.api().queue[h.api().queueIndex].id, 'c');
});

test('Queue commands expose the latest collection and modes within one event', () => {
  const h = queueHarness(),
    api = h.api();
  api.setQueue((previous) => previous.concat(track('e')));
  api.addToQueue(track('f'));
  api.setQueueIndex(3);
  api.cycleRepeatMode();
  api.cycleRepeatMode();
  assert.equal(api.queueRef.current.at(-1).id, 'f');
  assert.equal(api.queueIndexRef.current, 3);
  assert.equal(api.repeatModeRef.current, 'one');
  assert.equal(h.render().repeatMode, 'one');
});

test('Play next inserts an occurrence after the current track and can undo only that edit', () => {
  const h = queueHarness();
  let api = h.api();
  const current = api.queue[api.queueIndex];
  const undo = api.playNext(track('d'));
  api = h.render();
  assert.equal(api.queue[api.queueIndex], current);
  assert.deepEqual(
    Array.from(api.queue, (item) => item.id),
    ['a', 'b', 'c', 'd', 'd'],
  );
  assert.notEqual(api.queue[3].queueEntryId, api.queue[4].queueEntryId);
  assert.equal(undo(), true);
  assert.deepEqual(
    Array.from(h.render().queue, (item) => item.id),
    ['a', 'b', 'c', 'd'],
  );
});

test('Undo restores the shuffled order, duplicate occurrences and current cursor', () => {
  const h = queueHarness();
  h.api().setIsShuffle(true);
  h.api().setRepeatMode('all');
  let api = h.render();
  const originalQueue = api.queue;
  const current = originalQueue[api.queueIndex];
  const originalOrder = api.shuffleCycleRef.current.upcoming(
    originalQueue,
    current.queueEntryId,
    true,
  );
  const undoRemove = api.removeFromQueue(3);
  api = h.render();
  const undoClear = api.clearQueue(current);
  assert.equal(undoClear(), true);
  assert.equal(undoRemove(), true);
  api = h.render();
  assert.equal(api.queue, originalQueue);
  assert.equal(api.queue[api.queueIndex], current);
  assert.deepEqual(
    api.shuffleCycleRef.current.upcoming(api.queue, current.queueEntryId, true),
    originalOrder,
  );
  const staleUndo = api.playNext(track('new'));
  api.removeFromQueue(0);
  assert.equal(staleUndo(), false);
});

const cacheSource = new URL('../src/shared/hooks/useLibraryCaches.ts', import.meta.url);
function libraryBindings(bridge, offline = { getCachedTrackKeys: async () => [] }) {
  return {
    '../bridge/platformBridge': { platformBridge: bridge },
    '../services/offlineCacheService': {
      offlineCacheService: offline,
      offlineTrackKey,
      subscribeOfflineCacheChanges: () => () => {},
    },
  };
}
const readers = () => ({
  getLikedTrackIds: async () => [],
  getDislikedTrackIds: async () => [],
  getSavedAlbumIds: async () => [],
  getArtistMembership: async () => [],
});
for (const [field, setter, method, fresh, stale, retained] of [
  [
    'dislikedTrackIds',
    'setDislikedTrackIds',
    'getDislikedTrackIds',
    ['yt_new', 'sc_old'],
    ['sc_stale'],
    'sc_old',
  ],
  [
    'savedAlbumIds',
    'setSavedAlbumIds',
    'getSavedAlbumIds',
    ['yt_new', 'album-old'],
    ['sc_stale'],
    'album-old',
  ],
  [
    'followedArtistIds',
    'setFollowedArtistIds',
    'getArtistMembership',
    [
      { id: 'yt_new', name: 'New' },
      { id: 'artist-old', name: 'Old' },
    ],
    [{ id: 'sc_stale', name: 'Stale' }],
    'artist-old',
  ],
]) {
  test(
    'Library: delayed initial ' + field + ' snapshot cannot undo a committed mutation',
    async () => {
      const old = deferred(),
        current = deferred();
      let reads = 0;
      const bridge = readers();
      bridge[method] = () => (++reads === 1 ? old : current).promise;
      const h = hookRuntime(cacheSource, libraryBindings(bridge));
      const api = h.render();
      api[setter](new Set(['yt_new']));
      h.render();
      old.resolve(stale);
      await h.flush();
      assert.ok(h.api()[field].has('yt_new'));
      assert.equal(h.api()[field].has('sc_stale'), false);
      assert.equal(reads, 2);
      current.resolve(fresh);
      await h.flush();
      assert.ok(h.api()[field].has('yt_new'));
      assert.ok(h.api()[field].has(retained));
      h.unmount();
    },
  );
}

test('Library: an offline snapshot cannot restore a track removed while it was pending', async () => {
  const old = deferred(),
    current = deferred();
  let reads = 0;
  const h = hookRuntime(
    cacheSource,
    libraryBindings(readers(), {
      getCachedTrackKeys: () => (++reads === 1 ? old : current).promise,
    }),
  );
  const api = h.render();
  api.setCachedTrackIds(new Set());
  old.resolve(['sc_removed']);
  await h.flush();
  assert.equal(h.api().cachedTrackIds.has('sc_removed'), false);
  current.resolve(['yt_kept']);
  await h.flush();
  assert.equal(h.api().cachedTrackIds.has('yt_kept'), true);
  h.unmount();
});

function managerHarness(bridge, { offline, getDownloadOnLike = () => false } = {}) {
  const progress = new Map();
  return hookRuntime(new URL('../src/shared/hooks/useLibraryManager.ts', import.meta.url), {
    ...libraryBindings(bridge, offline),
    './useLibraryCaches': { source: cacheSource },
    '../services/youtubeAvailability.ts': { isYouTubeItemDisabled: () => false },
    '../utils/formatters': { detectTrackSource: () => 'youtube', resolveTrackCover: () => '' },
    '../utils/waveQueue': { matchesDislikedWaveTrack },
    '../types/musicDomain': { recordingKey },
    '../services/offlineDownloadProgress': {
      getOfflineDownloadProgress: (id) => progress.get(id) ?? null,
      setOfflineDownloadProgress: (id, value) => progress.set(id, value),
    },
    '../services/offlineDownloadSettings': { getDownloadOnLike },
    '../context/ToastContext': { emitToast() {} },
  });
}

test('Desktop library commands preserve false and reject missing or malformed flags', async () => {
  for (const [command, key] of [
    ['toggleLikeTrack', 'liked'],
    ['toggleSaveAlbum', 'saved'],
    ['toggleFollowArtist', 'followed'],
  ]) {
    const payload = { id: 'song' };
    let reply;
    const api = createDesktopApi({
      async invoke(channel, value) {
        assert.equal(channel, 'db:' + command);
        assert.equal(value, payload);
        return reply;
      },
    });
    for (const flag of [false, true]) {
      reply = { [key]: flag };
      assert.deepEqual(await api[command](payload), reply);
      reply = flag;
      assert.deepEqual(await api[command](payload), { [key]: flag });
    }
    for (reply of [null, {}, { [key]: 'false' }]) {
      await assert.rejects(api[command](payload), /Invalid library response/);
    }
  }
});

test('A like updates both memberships only after a single committed write', async () => {
  const song = track('yt_song');
  const actions = [];
  let liked = false;
  let rejectWrite = true;
  const h = managerHarness({
    ...readers(),
    getLikedTrackIds: async () => (liked ? [song.id] : []),
    getDislikedTrackIds: async () => (liked ? [] : [song.id]),
    toggleLikeTrack: async () => {
      if (rejectWrite) throw Error('Write rejected');
      liked = true;
      return { liked: true };
    },
    undislikeTrack: async () => actions.push('unexpected second write'),
  });
  h.render({
    onLike: (track) => actions.push(['like', track.id]),
    onUndislike: (id) => actions.push(['undo', id]),
  });
  await h.flush();
  assert.equal(await h.api().toggleLike(song), false);
  await h.flush();
  assert.equal(h.api().likedTrackIds.has(song.id), false);
  assert.equal(h.api().dislikedTrackIds.has(song.id), true);
  assert.deepEqual(actions, []);
  rejectWrite = false;
  assert.equal(await h.api().toggleLike(song), true);
  await h.flush();
  assert.equal(h.api().likedTrackIds.has(song.id), true);
  assert.equal(h.api().dislikedTrackIds.has(song.id), false);
  assert.deepEqual(actions, [
    ['like', song.id],
    ['undo', song.id],
  ]);
  h.unmount();
});

test('Download on like runs in the background for newly liked tracks with no offline copy', async () => {
  const song = track('yt_new'),
    cached = track('yt_cached');
  const liked = new Set(),
    requested = [];
  const download = deferred();
  let enabled = false;
  let rejectWrite = false;
  const h = managerHarness(
    {
      ...readers(),
      getLikedTrackIds: async () => [...liked],
      toggleLikeTrack: async ({ id }) => {
        if (rejectWrite) throw Error('Write rejected');
        if (liked.delete(id)) return { liked: false };
        liked.add(id);
        return { liked: true };
      },
      getFullStreamUrl: async ({ id }) => {
        requested.push(id);
        return 'https://example.test/fixture';
      },
    },
    {
      getDownloadOnLike: () => enabled,
      offline: {
        getCachedTrackKeys: async () => [],
        getCachedTrackUrl: async (id) =>
          id === cached.id ? 'media://offline/already-saved' : null,
        beginDownload: () => ({ signal: new AbortController().signal, finish() {} }),
        cacheTrack: () => download.promise,
      },
    },
  );
  h.render();
  assert.equal(await h.api().toggleLike(song), true);
  enabled = true;
  assert.equal(await h.api().toggleLike(song), false);
  rejectWrite = true;
  assert.equal(await h.api().toggleLike(song), false);
  assert.deepEqual(requested, []);
  rejectWrite = false;

  let result;
  const like = h
    .api()
    .toggleLike(song)
    .then((value) => {
      result = value;
    });
  await h.flush();
  assert.equal(result, true);
  assert.equal(await h.api().toggleLike(song), false);
  assert.equal(await h.api().toggleLike(song), true);
  assert.equal(await h.api().toggleLike(cached), true);
  assert.deepEqual(requested, [song.id]);
  download.resolve(true);
  await like;
  await h.flush();
  h.unmount();
});

test('A committed dislike skips a linked upload already playing and undo uses the original ID', async () => {
  const original = track('yt_song');
  const currentTrackRef = {
    current: { ...track('sc_other'), recordingId: recordingKey(original) },
  };
  const actions = [];
  const h = managerHarness({
    ...readers(),
    dislikeTrack: async () => true,
    undislikeTrack: async () => true,
  });
  h.render({
    currentTrackRef,
    nextTrack: (reason) => actions.push(reason),
    onDislike: (track) => actions.push(track.id),
    onUndislike: (id) => actions.push(id),
  });
  await h.flush();
  assert.equal(await h.api().dislikeTrack(original), true);
  assert.equal(await h.api().undislikeTrack(original.id), true);
  assert.deepEqual(actions, ['yt_song', 'dislike', 'yt_song']);
  h.unmount();
});

test('Disliking a favorite through the real library hook never re-likes it in SQLite', async (t) => {
  const db = new DatabaseManager(':memory:');
  await db.init();
  t.after(() => db.db.close());
  db.toggleLikeTrack({ deezer_id: 'yt_song', title: 'Song', artist: 'Artist' });
  let toggles = 0;
  const bridge = {
    ...readers(),
    getLikedTrackIds: async () => db.getLikedTrackIds(),
    getDislikedTrackIds: async () => db.getDislikedTrackIds(),
    dislikeTrack: async (song) => db.dislikeTrack(song),
    toggleLikeTrack: async (song) => {
      toggles++;
      return db.toggleLikeTrack({ ...song, deezer_id: String(song.id) });
    },
  };
  const h = managerHarness(bridge);
  h.render();
  await h.flush();
  assert.ok(h.api().likedTrackIds.has('yt_song'));
  assert.equal(await h.api().dislikeTrack(track('yt_song')), true);
  await h.flush();
  assert.equal(db.isTrackLiked('yt_song'), false);
  assert.equal(db.isTrackDisliked('yt_song'), true);
  assert.equal(h.api().likedTrackIds.has('yt_song'), false);
  assert.equal(toggles, 0);
  assert.equal(db.getLikedTrackIds().includes('undefined'), false);
  h.unmount();
});

test('Failed dislike/undislike commits preserve UI state and do not skip the playing song', async () => {
  let skips = 0;
  const bridge = {
    ...readers(),
    getLikedTrackIds: async () => ['yt_song'],
    getDislikedTrackIds: async () => ['yt_other'],
    dislikeTrack: async () => false,
    undislikeTrack: async () => false,
  };
  const h = managerHarness(bridge);
  h.render({
    currentTrackRef: { current: track('yt_song') },
    nextTrack: () => {
      skips++;
    },
  });
  await h.flush();
  assert.equal(await h.api().dislikeTrack(track('yt_song')), false);
  assert.equal(await h.api().undislikeTrack('yt_other'), false);
  await h.flush();
  assert.ok(h.api().likedTrackIds.has('yt_song'));
  assert.ok(h.api().dislikedTrackIds.has('yt_other'));
  assert.equal(skips, 0);
  h.unmount();
});
