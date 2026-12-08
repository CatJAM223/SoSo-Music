import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import ts from 'typescript';
import { createDailyDislikePolicy, dailyDislikeKey } from '../src/shared/utils/dailyDislikes.ts';
import { readWaveNovelty } from '../src/shared/types/wavePolicy.ts';
import { readWaveRecommendation } from '../src/shared/services/waveQuality.ts';
import {
  createDailyRecommendationLoader,
  selectDailyRecommendations,
  DAILY_RECOMMENDATIONS_KEY,
  DAILY_HISTORY_LIMIT,
  localRecommendationDay,
  orderDailyRepeats,
} from '../src/shared/utils/dailyRecommendations.ts';
import { waveMemoryTrack } from '../src/shared/services/waveMemory.ts';
import { createTasteTrackExclusionMatcher } from '../src/shared/utils/tastePolicy.ts';
import { recordingKey } from '../src/shared/types/musicDomain.ts';
import { normalizeWaveSeed } from '../src/shared/utils/waveRecommendations.ts';
import { hookRuntime } from './helpers/hookRuntime.mjs';
const song = (id, artist = 'Rejected Artist', title = 'First constellation') => ({
  id,
  title,
  artist: { name: artist },
  album: { title: '' },
  duration: 180,
  source: 'youtube',
});
const dislike = (id, title = 'First constellation', artist = 'Rejected Artist') => ({
  id,
  title,
  artist,
});
const two = [dislike('a'), dislike('b', 'Second horizon')];
function storage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
  };
}
function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { resolve, promise };
}

test('one daily dislike rejects the song and its copies, but only lowers the artist priority', () => {
  const disliked = [dislike('a')],
    policy = createDailyDislikePolicy(disliked);
  assert.equal(policy.accepts(song('a')), false);
  assert.equal(
    policy.accepts(song('copy', 'Rejected Artist', 'First constellation (Official Audio)')),
    false,
  );
  assert.equal(policy.accepts(song('other', 'Rejected Artist', 'Another horizon')), true);
  const selected = selectDailyRecommendations(
    [
      song('other', 'Rejected Artist', 'Another horizon'),
      song('fresh', 'Other artist', 'New orbit'),
    ],
    [],
    disliked,
  );
  assert.deepEqual(
    selected.map((t) => t.id),
    ['fresh', 'other'],
  );
  assert.equal(policy.artistFeedback['rejected artist'], -0.75);
});
test('A daily batch excludes dislikes past the packet boundary and preserves artist ranking', () => {
  const rows = Array.from({ length: 4096 }, (_, index) =>
    dislike(String(index), 'Previously rejected ' + index, 'Fixture Artist'),
  );
  rows.push(dislike('last', 'Existing distant constellation', 'Boundary Artist'));
  const policy = createDailyDislikePolicy(rows);
  const copy = song('copy', 'Boundary Artist', 'Existing distant constellation (Official Video)');
  assert.equal(policy.accepts(copy), false);
  assert.equal(policy.artistFeedback['boundary artist'], -0.75);
  const hidden = song('last', 'Different artist', 'Different title');
  const ranked = policy.select(
    [
      song('later', 'Boundary Artist', 'Another empty shore'),
      copy,
      hidden,
      song('first', 'Different artist', 'Moon over the ocean'),
    ],
    [],
  );
  assert.deepEqual(
    ranked.map((track) => track.id),
    ['first', 'later'],
  );
});
test('two disliked songs reduce artist priority without banning other songs or collaborations', () => {
  const policy = createDailyDislikePolicy(two);
  assert.equal(policy.acceptsArtist('Rejected Artist'), true);
  for (const candidate of [
    song('c', 'Rejected Artist', 'Third planet'),
    song('collab', 'Other feat. Rejected Artist', 'Third planet'),
  ])
    assert.equal(policy.accepts(candidate), true);
  assert.equal(policy.accepts(song('a')), false);
  assert.equal(policy.artistFeedback['rejected artist'], -1.5);
  assert.deepEqual(
    selectDailyRecommendations([song('c', 'Rejected Artist', 'Third planet')], [], two).map(
      (t) => t.id,
    ),
    ['c'],
  );
});

test('daily selection keeps one canonical recording across providers despite unrelated metadata', () => {
  const first = {
    ...song('sc_123', 'First Artist', 'First title'),
    recordingId: 'rec:soundcloud:123',
  };
  const alias = {
    ...song('yt_456', 'Second Artist', 'Other title'),
    recordingId: first.recordingId,
  };
  const other = song('yt_789', 'Third Artist', 'Different recording');
  assert.deepEqual(createDailyDislikePolicy([]).select([first, alias, other], []), [first, other]);
  const disliked = [first, { ...alias, artist: first.artist }].map((track) => ({
    ...track,
    artist: track.artist.name,
  }));
  assert.equal(createDailyDislikePolicy(disliked).artistFeedback['first artist'], -0.75);
});

test('copies, edits and ID aliases of one rejected song do not count as two artist rejections', () => {
  for (const rows of [
    [dislike('a'), dislike('dz_a', 'Second horizon')],
    [dislike('a'), dislike('copy', 'First constellation (slowed + reverb)')],
    [dislike('a'), dislike('copy', 'First constellation (Official Video)')],
  ]) {
    const policy = createDailyDislikePolicy(rows);
    assert.equal(policy.acceptsArtist('Rejected Artist'), true);
    assert.equal(policy.accepts(song('other', 'Rejected Artist', 'Third planet')), true);
  }
});
test('unknown artists do not suppress unrelated unknown recordings; undo recomputes persistent feedback', () => {
  const unknown = createDailyDislikePolicy([
    dislike('u1', 'First constellation', 'Unknown Artist'),
    dislike('u2', 'Second horizon', 'Unknown Artist'),
  ]);
  assert.equal(unknown.accepts(song('u3', 'Unknown Artist', 'Third planet')), true);
  const persisted = JSON.parse(JSON.stringify(two));
  assert.equal(createDailyDislikePolicy(persisted).artistFeedback['rejected artist'], -1.5);
  persisted.pop();
  assert.equal(createDailyDislikePolicy(persisted).acceptsArtist('Rejected Artist'), true);
  assert.equal(dailyDislikeKey(new Set(['dz_a', 'a', 'b'])), dailyDislikeKey(new Set(['b', 'a'])));
  assert.notEqual(dailyDislikeKey(['a']), dailyDislikeKey(['a', 'b']));
});
test('daily cache refreshes on a dislike and undo, survives restart, and rejects an old-policy cache', async () => {
  const saved = storage();
  let calls = 0;
  const now = () => new Date(2026, 9, 16, 12),
    fetch = async () => [song('result-' + ++calls, 'Other artist', 'Different song')];
  saved.setItem(
    DAILY_RECOMMENDATIONS_KEY,
    JSON.stringify({
      day: localRecommendationDay(now()),
      tasteRevision: 0,
      tracks: [song('legacy')],
    }),
  );
  const load = createDailyRecommendationLoader(saved, fetch, now),
    empty = dailyDislikeKey([]),
    one = dailyDislikeKey(['a']),
    both = dailyDislikeKey(['a', 'b']);
  await load(empty);
  assert.equal(calls, 1, 'Invalidate pre-fix persisted lists');
  await load(one);
  await load(both);
  assert.equal(calls, 3);
  await createDailyRecommendationLoader(saved, fetch, now)(both);
  assert.equal(calls, 3, 'Fresh snapshot survives restart');
  await load(one);
  assert.equal(calls, 4, 'Undo also refreshes recommendations');
});
test('a response started before a dislike cannot overwrite a newer daily snapshot', async () => {
  const saved = storage(),
    old = deferred();
  let calls = 0;
  const load = createDailyRecommendationLoader(
    saved,
    () => (++calls === 1 ? old.promise : Promise.resolve([song('fresh', 'Other artist')])),
    () => new Date(2026, 9, 16),
  );
  const pending = load(dailyDislikeKey([]));
  await Promise.resolve();
  await load(dailyDislikeKey(['a', 'b']));
  old.resolve([song('stale')]);
  await pending;
  assert.equal(JSON.parse(saved.getItem(DAILY_RECOMMENDATIONS_KEY)).tracks[0].id, 'fresh');
  assert.equal((await load(dailyDislikeKey(['a', 'b']))).tracks[0].id, 'fresh');
});
function dailyHandler(db, fetch) {
  const source = fs.readFileSync(
      new URL('../src/desktop/main/ipc/catalogHandlers.ts', import.meta.url),
      'utf8',
    ),
    tree = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  let handlerSource, handler;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(tree) === 'ipcMain.handle' &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === 'music:getRecommendedTracks'
    )
      handlerSource = node.getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(handlerSource);
  vm.runInNewContext(stripTypeScriptTypes(handlerSource), {
    ipcMain: { handle: (_, fn) => (handler = fn) },
    dbManager: {
      getTastePolicy: () => ({ revision: 0, exclusions: [] }),
      getPlaylistRecommendationTracks: () => [],
      ...db,
    },
    createTasteTrackExclusionMatcher,
    recordingKey,
    WaveEngine: { getWaveBatch: fetch },
    normalizeWaveSeed,
    selectDailyRecommendations,
    DAILY_HISTORY_LIMIT,
    orderDailyRepeats,
    waveMemoryTrack,
    identifyCatalogTracks: (tracks) => tracks,
    createDailyDislikePolicy,
    readWaveNovelty,
    readWaveRecommendation,
  });
  return handler;
}
test('daily IPC preserves artists while applying negative preference and exact song dislikes', async () => {
  let rows = JSON.parse(JSON.stringify(two)),
    args;
  const db = {
    getDislikedWaveTracks: () => rows,
    getDislikedTrackIds: () => rows.map((t) => t.id),
    getLikedTracks: () => [
      song('liked', 'Rejected Artist', 'Old favorite'),
      song('good', 'Other artist', 'Good anchor'),
    ],
    getTasteLikedTracks: () => db.getLikedTracks(),
    getWaveTasteTracks: () => [],
    getFollowedArtists: () => [{ name: 'Rejected Artist' }, { name: 'Other artist' }],
    getScrobbledTopArtists: () => [],
    getListeningHistory: () => [],
  };
  const handler = dailyHandler(db, async (...values) => {
    args = values;
    return [
      song('rejected', 'Rejected Artist', 'Third planet'),
      song('accepted', 'Other artist', 'New orbit'),
    ];
  });
  assert.deepEqual(
    Array.from(await handler(null, []), (t) => t.id),
    ['accepted', 'rejected'],
  );
  assert.equal(
    args[1].some((t) => t.artist.name === 'Rejected Artist'),
    true,
  );
  assert.equal(
    args[3].some((a) => a.name === 'Rejected Artist'),
    true,
  );
  assert.equal(args[5].artistFeedback['rejected artist'], -1.5);
  assert.equal(args[6], false, 'Daily feedback must not mutate the wave session');
  rows = rows.slice(0, 1);
  const afterUndo = await handler(null, []);
  assert.ok(afterUndo.some((t) => t.id === 'rejected'));
  assert.equal(args[5].artistFeedback['rejected artist'], -0.75);
});
test('daily IPC refills filtered batches and rejects yesterday reuploads across provider IDs', async () => {
  const previous = song('old-upload', 'Yesterday artist', 'Yesterday constellation');
  const db = {
    getDislikedWaveTracks: () => [],
    getDislikedTrackIds: () => [],
    getLikedTracks: () => [song('anchor', 'Favorite artist', 'Taste anchor')],
    getTasteLikedTracks: () => db.getLikedTracks(),
    getWaveTasteTracks: () => [],
    getFollowedArtists: () => [],
    getScrobbledTopArtists: () => [],
    getListeningHistory: () => [],
  };
  let calls = 0;
  const handler = dailyHandler(db, async (...args) => {
    calls++;
    if (calls === 1)
      return [1, 2, 3, 4].map((i) => song('new' + i, 'Artist ' + i, 'Fresh orbit ' + i));
    assert.ok(args[2].includes('new1'));
    assert.equal(args[5].recentTracks.at(-1).id, previous.id);
    return [
      song('other-upload', 'Yesterday artist', 'Yesterday constellation (Official Audio)'),
      song('fifth', 'Fifth artist', 'Fifth orbit'),
    ];
  });
  const result = await handler(null, [previous.id], [previous]);
  assert.equal(calls, 2);
  assert.equal(result.length, 5);
  assert.ok(!result.some((t) => t.id === 'other-upload'));
});

test('daily IPC drops playlist tracks from cached and freshly generated recommendations', async () => {
  const known = { ...song('yt_owned', 'Slipknot', 'Custer'), recordingId: 'rec:youtube:owned' };
  const knownAlias = { ...known, id: 'sc_554', title: 'Different upload title' };
  const fresh = song('fresh', 'New artist', 'New song');
  const db = {
    getDislikedWaveTracks: () => [],
    getDislikedTrackIds: () => [],
    getLikedTracks: () => [song('liked')],
    getTasteLikedTracks: () => [song('liked')],
    getWaveTasteTracks: () => [],
    getFollowedArtists: () => [],
    getScrobbledTopArtists: () => [],
    getListeningHistory: () => [],
    getPlaylistRecommendationTracks: () => [known],
  };
  const handler = dailyHandler(db, async (_mood, _seeds, exclusions) => {
    assert.ok(exclusions.includes(known.id));
    return [known, knownAlias, fresh];
  });
  assert.deepEqual(
    Array.from(await handler(null, [], [], { retainedTracks: [known] }), (track) => track.id),
    [fresh.id],
  );
});

test('daily cache revalidates saved tracks on launch and when playlist membership changes', async () => {
  const saved = storage();
  let revision = 0;
  const start = () =>
    createDailyRecommendationLoader(
      saved,
      async (_ids, _previous, options) => {
        validations.push(options.retainedTracks.map((track) => track.id));
        return revision === 0 ? [song('existing')] : [song('replacement')];
      },
      () => new Date(2026, 10, 30),
      () => 0,
      () => revision,
    );
  const validations = [];
  await start()();
  const load = start();
  await load();
  await load();
  revision++;
  assert.equal((await load()).tracks[0].id, 'replacement');
  assert.deepEqual(validations, [[], ['existing'], ['existing']]);
});

test('partial daily snapshots retry after five minutes and carry previous song metadata', async () => {
  const saved = storage();
  let stamp = new Date(2026, 9, 31, 12).getTime(),
    calls = 0;
  const first = song('first');
  const load = createDailyRecommendationLoader(
    saved,
    async (ids, previous, options) => {
      calls++;
      if (calls > 1) {
        assert.deepEqual(ids, []);
        assert.deepEqual(previous, []);
        assert.equal(options.retainedTracks[0].title, first.title);
      }
      return [first];
    },
    () => new Date(stamp),
  );
  await load();
  await load();
  assert.equal(calls, 1);
  stamp += 5 * 60 * 1000;
  await load();
  assert.equal(calls, 2);
});

function dailyHook(fetch, useWindowVisible = () => true) {
  const window = Object.assign(new EventTarget(), {
      localStorage: storage(),
      electronAPI: { getRecommendedTracks: fetch },
    }),
    document = new EventTarget();
  return hookRuntime(
    new URL('../src/desktop/ui/hooks/useDailyRecommendations.ts', import.meta.url),
    {
      '../../../shared/hooks/useWindowVisible': { useWindowVisible },
      '../../../shared/hooks/useTastePolicy': {
        readTastePolicy: () => ({ revision: 0 }),
        refreshTastePolicy: async () => ({ revision: 0 }),
      },
      '../../../shared/utils/dailyRecommendations': {
        createDailyRecommendationLoader,
        localRecommendationDay,
      },
      '../../../shared/utils/dailyDislikes': { dailyDislikeKey },
    },
    { window, document },
  );
}
test('actual daily hook clears the old artist immediately on dislike and publishes the refreshed list', async () => {
  const fresh = deferred();
  let calls = 0;
  const h = dailyHook(() => (++calls === 1 ? Promise.resolve([song('old')]) : fresh.promise));
  h.render(new Set());
  await h.flush();
  assert.equal(h.api().tracks[0].id, 'old');
  h.render(new Set(['a', 'b']));
  assert.equal(h.api().loading, true);
  assert.equal(h.api().tracks.length, 0);
  await h.flush();
  fresh.resolve([song('fresh', 'Other artist')]);
  await h.flush();
  assert.equal(h.api().tracks[0].id, 'fresh');
  assert.equal(calls, 2);
  h.unmount();
  assert.equal(h.timers(), 0);
});
test('actual daily hook ignores late pre-dislike responses and pending completion after unmount', async () => {
  const old = deferred(),
    fresh = deferred();
  let calls = 0;
  const h = dailyHook(() => (++calls === 1 ? old.promise : fresh.promise));
  h.render(new Set());
  await h.flush();
  h.render(new Set(['a', 'b']));
  await h.flush();
  fresh.resolve([song('fresh', 'Other artist')]);
  await h.flush();
  old.resolve([song('stale')]);
  await h.flush();
  assert.equal(h.api().tracks[0].id, 'fresh');
  const pending = deferred(),
    h2 = dailyHook(() => pending.promise);
  h2.render(new Set());
  await h2.flush();
  h2.unmount();
  pending.resolve([song('late')]);
  await new Promise((r) => setImmediate(r));
  assert.equal(h2.lateUpdates(), 0);
  h.unmount();
});

test('The daily view postpones starting a new selection until the window is visible', async () => {
  let visible = false;
  let calls = 0;
  const h = dailyHook(
    async () => {
      calls++;
      return [song('fresh')];
    },
    () => visible,
  );
  h.render(new Set());
  await h.flush();
  assert.equal(calls, 0);
  visible = true;
  h.render();
  await h.flush();
  assert.equal(calls, 1);
  assert.equal(h.api().tracks[0].id, 'fresh');
  h.unmount();
});
