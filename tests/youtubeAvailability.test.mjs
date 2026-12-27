import { resolvePlayerStream } from '../src/shared/services/playerStreamResolution.ts';
import { fixture } from './helpers/playbackFixture.mjs';
import test from 'node:test';
import { offlineTrackKey } from '../src/shared/services/offlineCacheService.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as tastePolicy from '../src/shared/utils/tastePolicy.ts';
import * as access from '../src/shared/services/youtubeAvailability.ts';
import * as playbackIntent from '../src/shared/utils/playbackIntent.ts';
const yt = { id: 'yt_fixture', source: 'youtube' },
  sc = { id: 'sc_fixture', source: 'soundcloud' };
function desktop(t) {
  const priorWindow = globalThis.window,
    priorStorage = globalThis.localStorage,
    values = new Map();
  globalThis.window = { desktopAPI: { connectYouTubeAccount() {} } };
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  t.after(() => {
    globalThis.window = priorWindow;
    globalThis.localStorage = priorStorage;
  });
  return values;
}
function callback(name, file) {
  const source = fs.readFileSync(new URL('../src/shared/hooks/' + file, import.meta.url), 'utf8');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name && node.initializer)
      found = ts.isCallExpression(node.initializer)
        ? node.initializer.arguments[0]
        : node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(found, 'Missing actual callback ' + name);
  // Mutations affect only this test extraction, never the production file.
  if (process.env.SOSO_CALLBACK_TEST_MUTATION === name) return '(()=>{})';
  return ts.transpileModule('(' + found.getText(tree) + ')', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}
test('YouTube opt-out persists, notifies only changes and leaves SoundCloud available', (t) => {
  const values = desktop(t);
  let notifications = 0;
  const off = access.subscribeYouTubeAvailability(() => notifications++);
  t.after(off);
  access.setYouTubePlaybackDisabled(true);
  access.setYouTubePlaybackDisabled(true);
  assert.equal(notifications, 1);
  assert.equal(values.get('soso_youtube_playback_opt_out'), 'true');
  assert.equal(access.isYouTubeItemDisabled(yt), true);
  assert.equal(access.isYouTubeItemDisabled(sc), false);
  assert.equal(access.isYouTubeItemDisabled({ ...yt, source: 'soundcloud' }), true);
  assert.equal(access.youtubeDisabledProps(yt, true).inert, true);
  assert.deepEqual(access.youtubeDisabledProps(sc, true), {});
  access.setYouTubePlaybackDisabled(false);
  assert.equal(notifications, 2);
  assert.equal(values.size, 0);
});
test('Persisted opt-out is read in a fresh renderer and ignored when the desktop feature is unavailable', (t) => {
  const values = desktop(t);
  values.set('soso_youtube_playback_opt_out', 'true');
  assert.equal(access.isYouTubePlaybackDisabled(), true);
  globalThis.window = { desktopAPI: {} };
  assert.equal(access.isYouTubePlaybackDisabled(), false);
  assert.equal(access.isYouTubeItemDisabled(yt), false);
});
test('A legacy opt-out created by dismissing a warning does not block playback', (t) => {
  const values = desktop(t);
  values.set('soso_youtube_playback_disabled', 'true');
  assert.equal(access.isYouTubePlaybackDisabled(), false);
});
test('Unavailable YouTube queue items are skipped in either direction with bounded repeat and empty queues', (t) => {
  desktop(t);
  access.setYouTubePlaybackDisabled(true);
  const queue = [yt, sc, { ...yt, id: 'yt_second' }];
  assert.equal(access.availableQueueIndex(queue, 0, 1, false), 1);
  assert.equal(access.availableQueueIndex(queue, 2, -1, false), 1);
  assert.equal(access.availableQueueIndex(queue, 2, 1, true), 1);
  assert.equal(access.availableQueueIndex(queue, 2, 1, false), -1);
  assert.equal(access.availableQueueIndex([yt], 0, 1, true), -1);
  assert.equal(access.availableQueueIndex([], 0, 1, true), -1);
});
const ref = (current) => ({ current });
const checked = (name, fn) => (process.env.SOSO_CALLBACK_TEST_MUTATION === name ? () => {} : fn);
function player(t, queue = [sc, yt], initialPlayback = null) {
  const f = fixture({
    availability: access,
    queue,
    initialPlayback,
    resolve: async (item) =>
      item.source === 'youtube'
        ? 'https://rr1.googlevideo.com/videoplayback?itag=140'
        : 'https://media.example/audio.mp3',
  });
  t.after(() => f.h.unmount());
  return f;
}

test('Playback opt-out gate blocks YouTube, admits SoundCloud and selects an available queue item', async (t) => {
  desktop(t);
  access.setYouTubePlaybackDisabled(true);
  const f = player(t);
  const play = checked('playTrack', f.h.api().playTrack);
  await play(yt);
  await f.h.flush();
  assert.equal(f.h.api().currentTrack, null);
  assert.deepEqual(f.bridgeCalls, []);
  await play(sc);
  await f.h.flush();
  assert.deepEqual(f.bridgeCalls, [sc.id]);
  assert.equal(f.audio.src, 'https://media.example/audio.mp3');
  await play(yt);
  await f.h.flush();
  assert.equal(f.h.api().currentTrack.id, sc.id);
  assert.equal(f.audio.src, 'https://media.example/audio.mp3');
  assert.deepEqual(f.bridgeCalls, [sc.id]);
  await play(yt, [yt, sc]);
  await f.h.flush();
  assert.equal(f.h.api().currentTrack.id, sc.id);
  assert.equal(f.props.queueIndexRef.current, 1);
  assert.ok(!f.bridgeCalls.includes(yt.id));
  access.setYouTubePlaybackDisabled(false);
  await play(yt);
  await f.h.flush();
  assert.equal(f.bridgeCalls.at(-1), yt.id);
});

test('Play/pause opt-out has positive resume/pause controls for both providers', async (t) => {
  desktop(t);
  access.setYouTubePlaybackDisabled(true);
  for (const item of [yt, sc]) {
    const f = player(t, [item], { track: item, position: 0, queueIndex: 0 });
    const toggle = checked('togglePlay', f.h.api().togglePlay);
    if (item === yt) {
      toggle();
      await f.h.flush();
      assert.deepEqual(f.bridgeCalls, []);
      access.setYouTubePlaybackDisabled(false);
    }
    toggle();
    await f.h.flush();
    assert.equal(f.audio.plays, 1);
    f.audio.paused = false;
    f.audio.dispatchEvent(new Event('playing'));
    toggle();
    await f.h.flush();
    assert.equal(f.audio.paused, true);
    assert.equal(f.h.api().isPlaying, false);
    access.setYouTubePlaybackDisabled(true);
  }
});

test('Prefetch opt-out preserves permitted requests and skips blocked YouTube', (t) => {
  desktop(t);
  access.setYouTubePlaybackDisabled(true);
  const f = player(t);
  const sources = f.bindings['./playbackSources.ts'].createPlaybackSources({
    audio: () => f.audio,
    state: {},
    tasks: { pending: false },
    media: {},
  });
  const prefetch = checked('prefetchTrackStream', sources.prefetchTrackStream);
  f.audio.paused = false;
  f.audio.readyState = 4;
  prefetch(yt);
  assert.deepEqual(f.background, []);
  prefetch(sc);
  assert.deepEqual(f.background, [['prefetch', sc.id]]);
  access.setYouTubePlaybackDisabled(false);
  prefetch(yt);
  assert.deepEqual(f.background, [
    ['prefetch', sc.id],
    ['prefetch', yt.id],
  ]);
});

test('Snippet opt-out keeps both permitted providers resolving while blocked YouTube stays inert', async (t) => {
  desktop(t);
  access.setYouTubePlaybackDisabled(true);
  const requests = [],
    requestSignals = [],
    selected = [],
    loads = [],
    scope = {
      ...access,
      ...playbackIntent,
      ...tastePolicy,
      AbortController,
      snippetAudioRef: ref({ pause() {}, removeAttribute() {}, load() {}, currentTime: 0 }),
      preparePlayerAudio() {},
      syncSnippetVolume() {},
      streamRequestIdRef: ref(0),
      streamAbortRef: ref(null),
      onPauseMainAudio: () => {},
      setSnippetTrack: (track) => selected.push(track.id),
      setSnippetProgress: () => {},
      setIsSnippetPlaying: () => {},
      DEFAULT_TRACK_DURATION: 180,
      resolvedStreamCache: ref(new Map()),
      STREAM_URL_MAX_AGE_MS: 300000,
      snippetStartRef: ref(0),
      snippetEndRef: ref(0),
      SNIPPET_DURATION: 15,
      snippetHlsRef: ref(null),
      snippetTrackRef: ref(null),
      snippetLoadVersionRef: ref(0),
      snippetWantsPlayRef: ref(false),
      snippetRetryRef: ref(null),
      snippetFailureRef: ref(null),
      snippetNeedsResolveRef: ref(false),
      resolvePlayerStream,
      PlaybackLogger: { info() {}, warn() {} },
      emitToast() {},
      isPlayableDirectAudioUrl: () => false,
      detectTrackSource: (track) => track.source,
      loadStreamIntoAudio: (...args) => loads.push(args),
      platformBridge: {
        getFullStreamUrl: async (track, _options, signal) => {
          requests.push(track.id);
          requestSignals.push(signal);
          return null;
        },
      },
      console: {
        warn: (error) => {
          throw error;
        },
      },
    };
  const preview = vm.runInNewContext(callback('previewSnippet', 'useSnippetController.ts'), scope);
  preview(yt);
  await Promise.resolve();
  assert.deepEqual(requests, []);
  assert.deepEqual(selected, []);
  assert.deepEqual(loads, []);
  assert.equal(scope.streamRequestIdRef.current, 0);
  assert.equal(scope.streamAbortRef.current, null);
  preview(sc);
  await Promise.resolve();
  assert.deepEqual(requests, [sc.id]);
  assert.deepEqual(selected, [sc.id]);
  access.setYouTubePlaybackDisabled(false);
  preview(yt);
  await Promise.resolve();
  assert.deepEqual(requests, [sc.id, yt.id]);
  assert.deepEqual(selected, [sc.id, yt.id]);
  assert.equal(scope.streamRequestIdRef.current, 2);
  assert.equal(requestSignals[0].aborted, true, 'replacement cancels the old snippet stream owner');
  assert.equal(requestSignals[1].aborted, false);
});

test('Offline download opt-out blocks all side effects and permits actual saving when allowed', async (t) => {
  desktop(t);
  access.setYouTubePlaybackDisabled(true);
  const requests = [],
    saved = [],
    progress = [],
    scope = {
      ...access,
      ...playbackIntent,
      ...tastePolicy,
      AbortController,
      getOfflineDownloadProgress: () => null,
      offlineTrackKey,
      setOfflineDownloadProgress: (id, value) => progress.push([id, value]),
      emitToast: () => {},
      detectTrackSource: (track) => track.source,
      platformBridge: {
        getFullStreamUrl: async (track) => {
          requests.push(track.id);
          return 'https://media.example/audio.mp3';
        },
      },
      offlineCacheService: {
        beginDownload: () => ({ signal: new AbortController().signal, finish() {} }),
        cacheTrack: async (track, url) => {
          saved.push([track.id, url]);
          return true;
        },
      },
      refreshCachedTracks: async () => {},
      console: {
        error: (error) => {
          throw error;
        },
      },
    };
  const download = vm.runInNewContext(
    callback('cacheTrackForOffline', 'useLibraryManager.ts'),
    scope,
  );
  assert.equal(await download(yt), false);
  assert.deepEqual(requests, []);
  assert.deepEqual(saved, []);
  assert.deepEqual(progress, []);
  assert.equal(await download(sc), true);
  assert.deepEqual(requests, [sc.id]);
  assert.deepEqual(saved, [[sc.id, 'https://media.example/audio.mp3']]);
  access.setYouTubePlaybackDisabled(false);
  assert.equal(await download(yt), true);
  assert.deepEqual(requests, [sc.id, yt.id]);
  assert.deepEqual(progress.at(-1), [yt.id, null]);
});

test('Actual next-track callback skips blocked items and stops an all-YouTube repeat queue', async (t) => {
  desktop(t);
  access.setYouTubePlaybackDisabled(true);
  const f = player(t, [sc, yt, { ...sc, id: 'sc_second' }]);
  await f.h.api().nextTrack();
  await f.h.flush();
  assert.equal(f.props.queueIndexRef.current, 2);
  assert.deepEqual(f.bridgeCalls, ['sc_second']);
  f.props.queueRef.current = [yt];
  f.props.queueIndexRef.current = 0;
  f.props.repeatModeRef.current = 'all';
  await f.h.api().nextTrack();
  await f.h.flush();
  assert.deepEqual(f.bridgeCalls, ['sc_second']);
  assert.equal(f.h.api().playbackPhase, 'ended');
  assert.equal(f.audio.paused, true);
});
