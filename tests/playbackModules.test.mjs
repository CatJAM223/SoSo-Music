import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlaybackState } from '../src/shared/services/playbackState.ts';
import { createPlaybackQueue } from '../src/shared/services/playbackQueue.ts';
import { createPlaybackTaskScope } from '../src/shared/services/playbackTaskScope.ts';
import {
  remainingStartupBudget,
  PLAYBACK_STARTUP_BUDGET_MS,
} from '../src/shared/utils/playbackStartupBudget.ts';
import { attachProgressiveAudio } from '../src/shared/services/progressiveAudio.ts';

test('pause cancels a pending source but preserves a ready source for resume', () => {
  const tasks = createPlaybackTaskScope();
  const first = tasks.begin(false, 100);
  const pending = tasks.signal;
  tasks.pause(true);
  assert.equal(pending.aborted, true);
  assert.notEqual(tasks.requestId, first);
  assert.equal(tasks.pending, false);
  assert.equal(tasks.needsResolve, true);
  const second = tasks.begin(false, 200);
  const ready = tasks.signal;
  const load = tasks.nextLoad();
  tasks.pending = false;
  tasks.pause(true);
  assert.equal(tasks.requestId, second);
  assert.equal(ready.aborted, false);
  assert.notEqual(tasks.loadId, load);
  assert.equal(tasks.needsResolve, false);
});

test('replacing a stream inherits its startup deadline while a new selection gets a full budget', () => {
  const tasks = createPlaybackTaskScope();
  tasks.begin(false, 100);
  const original = tasks.signal;
  tasks.begin(true, 1100);
  assert.equal(original.aborted, true);
  assert.equal(remainingStartupBudget(tasks.signal, 1100), PLAYBACK_STARTUP_BUDGET_MS - 1000);
  tasks.begin(false, 2100);
  assert.equal(remainingStartupBudget(tasks.signal, 2100), PLAYBACK_STARTUP_BUDGET_MS);
});

test('a late wave refill cannot advance a different occurrence of the same recording', async () => {
  const refill = Promise.withResolvers();
  const events = [];
  let current = { id: 'song', queueEntryId: 'first' };
  const deps = {
    queueRef: { current: [current] },
    queueIndexRef: { current: 0 },
    isWaveActiveRef: { current: true },
    isWaveStartingRef: { current: false },
    fetchMoreWaveTracks: () => refill.promise,
    setQueueIndex: (index) => events.push(index),
  };
  const queue = createPlaybackQueue({
    bindings: () => deps,
    current: () => current,
    request: () => 1,
    intent: () => 1,
  });
  const pending = queue.next({
    loading: () => events.push('loading'),
    play: () => events.push('play'),
    stop: () => events.push('stop'),
    unavailable: () => events.push('unavailable'),
  });
  current = { ...current, queueEntryId: 'replacement' };
  deps.queueRef.current = [current, { id: 'another' }];
  refill.resolve();
  await pending;
  assert.deepEqual(events, ['loading']);
});

test('playback publishes direction with the queue entry and preserves it on metadata updates', () => {
  const first = { id: 'song', queueEntryId: 'first', duration: 80 };
  const second = { ...first, queueEntryId: 'second' };
  const observed = [];
  let mounted = true;
  const state = createPlaybackState(
    { track: first, position: 23 },
    () => mounted,
    (key) => observed.push([key, state.getSnapshot()]),
  );
  const before = state.getSnapshot();
  assert.equal(before.currentTime, 23);
  assert.equal(before.playbackPhase, 'paused');
  state.setCurrentTrack(second, 'next');
  state.setCurrentTrack((track) => ({ ...track, duration: 82 }));
  assert.deepEqual(
    observed.map(([key, s]) => [key, s.currentTrack.queueEntryId, s.trackChangeDirection]),
    [
      ['currentTrack', 'second', 'next'],
      ['currentTrack', 'second', 'next'],
    ],
  );
  assert.equal(before.currentTrack, first);
  assert.equal(observed[0][1].currentTrack.duration, 80);
  const latest = state.getSnapshot();
  assert.ok(Object.isFrozen(latest));
  state.setCurrentTime(23);
  mounted = false;
  state.setIsPlaying(true);
  state.setCurrentTrack(first);
  state.transition('playing');
  assert.equal(state.getSnapshot(), latest);
  assert.equal(observed.length, 2);
});

test('selection publishes track, time and loading flags together through stable live references', () => {
  const first = { id: 'song', queueEntryId: 'first', duration: 80 };
  const second = { id: 'another', queueEntryId: 'second', duration: 132 };
  const observations = [];
  let mounted = true;
  const state = createPlaybackState(
    { track: first, position: 56 },
    () => mounted,
    () => observations.push(state.getSnapshot()),
  );
  const { currentTrackRef, isPlayingRef } = state;
  state.setIsPlaying(true);
  assert.equal(isPlayingRef.current, true);
  observations.length = 0;
  state.beginTrack(second, 12, 'next');
  assert.equal(observations.length, 1);
  const [snapshot] = observations;
  assert.equal(snapshot.currentTrack, second);
  assert.equal(snapshot.currentTime, 12);
  assert.equal(snapshot.duration, 132);
  assert.equal(snapshot.trackChangeDirection, 'next');
  assert.equal(snapshot.isLoadingTrack, true);
  assert.equal(snapshot.playbackPhase, 'preparing');
  assert.equal(isPlayingRef.current, false);
  assert.equal(currentTrackRef.current, second);
  state.setCurrentTrack({ ...second, title: 'Updated' });
  assert.equal(currentTrackRef.current.title, 'Updated');
  mounted = false;
  state.beginTrack(first, 0, 'previous');
  assert.equal(currentTrackRef.current.id, second.id);
  assert.equal(observations.length, 2);
});

test('a recovery stays in its own phase while loading', () => {
  const state = createPlaybackState(
    null,
    () => true,
    () => {},
  );
  state.setIsLoadingTrack(true);
  assert.equal(state.getSnapshot().playbackPhase, 'preparing');
  state.transition('recovering');
  state.setIsLoadingTrack(true);
  assert.equal(state.getSnapshot().playbackPhase, 'recovering');
});

function progressive() {
  const audio = new EventTarget();
  const pending = Promise.withResolvers();
  audio.play = () => pending.promise;
  const events = [];
  let stale = false;
  const load = {
    audio,
    url: 'https://example.test/track.mp3',
    prepareOnly: false,
    pendingSeeks: new Map(),
    pendingStarts: new Map(),
    isStaleLoad: () => stale,
    onAttached: () => events.push('attached'),
    onSeek: () => events.push('seek'),
    onStarted: () => events.push('started'),
    onFailure: () => events.push('failed'),
  };
  return {
    audio,
    pending,
    load,
    events,
    replace: () => {
      stale = true;
    },
  };
}

test('a late play promise cannot affect a replacement source or remove its startup cleanup', async () => {
  for (const outcome of ['resolve', 'reject']) {
    const { audio, pending, load, events, replace } = progressive();
    attachProgressiveAudio(load);
    replace();
    const replacement = () => {};
    load.pendingStarts.set(audio, replacement);
    pending[outcome](new Error('old load'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['attached']);
    assert.equal(load.pendingStarts.get(audio), replacement);
  }
});

test('progressive playback retries a rejected initial seek when the decoder becomes ready', async () => {
  const { audio, pending, load, events } = progressive();
  audio.readyState = 1;
  audio.duration = 55;
  const attempts = [];
  Object.defineProperty(audio, 'currentTime', {
    set(value) {
      attempts.push(value);
      if (audio.readyState < 3) throw new Error('not seekable yet');
    },
  });
  attachProgressiveAudio({ ...load, startSeekSeconds: 64 });
  audio.readyState = 3;
  audio.dispatchEvent(new Event('canplay'));
  audio.dispatchEvent(new Event('canplay'));
  pending.resolve();
  await pending.promise;
  assert.deepEqual(attempts, [55, 55]);
  assert.deepEqual(events, ['attached', 'seek', 'started']);
  assert.equal(load.pendingSeeks.size, 0);
  assert.equal(load.pendingStarts.size, 0);
});
