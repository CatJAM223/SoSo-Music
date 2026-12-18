import test from 'node:test';
import assert from 'node:assert/strict';
import Hls from 'hls.js';
import { attachHlsAudio } from '../src/shared/services/hlsAudio.ts';
import { createStallRecovery } from '../src/shared/services/stallRecovery.ts';

function stalledFixture(t, readyState = 2) {
  const timers = t.mock.timers;
  const audio = { paused: false, src: 'https://audio.test/track', currentTime: 0, readyState };
  const state = { requestId: 1, track: { id: 'track' } };
  let recoveries = 0;
  const recovery = createStallRecovery(
    () => state,
    () => recoveries++,
  );
  return {
    audio,
    state,
    schedule: () => recovery.schedule(audio),
    cancel: recovery.cancel,
    fire() {
      recovery.schedule(audio);
      timers.tick(8000);
    },
    recoveries: () => recoveries,
  };
}
test('Audio watchdog retries a stalled source with only the current frame buffered', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = stalledFixture(t);
  h.fire();
  assert.equal(h.recoveries(), 1);
});
test('Audio watchdog leaves future buffered data and actual playback progress alone', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const buffered = stalledFixture(t, 3);
  buffered.fire();
  assert.equal(buffered.recoveries(), 0);
  const progressed = stalledFixture(t);
  progressed.schedule();
  progressed.audio.currentTime = 1;
  progressed.fire();
  assert.equal(progressed.recoveries(), 0);
});

test('A stall timer can be cancelled after progress extends the deadline', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = stalledFixture(t);
  h.schedule();
  h.audio.currentTime = 3;
  h.fire();
  h.cancel();
  t.mock.timers.tick(8000);
  assert.equal(h.recoveries(), 0);
});

function hlsFixture({
  stale = false,
  throws = false,
  destroyThrows = false,
  attachThrows = false,
} = {}) {
  const callbacks = new Map();
  let timeout;
  const calls = [],
    positions = [],
    failures = [];
  const audio = { currentTime: 42 };
  const slot = { current: null };
  const hls = {
    on(event, fn) {
      callbacks.set(event, fn);
    },
    attachMedia() {
      if (attachThrows) throw Error('attach');
    },
    loadSource() {},
    startLoad() {
      calls.push('reload');
      if (throws) throw Error('network');
    },
    recoverMediaError() {
      calls.push('recover');
    },
    destroy() {
      calls.push('destroy');
      callbacks.get(Hls.Events.DESTROYING)?.();
      audio.currentTime = 0;
      if (destroyThrows) throw Error('detach');
    },
  };
  attachHlsAudio(
    {
      hls,
      slot,
      audio,
      trackId: 'fixture',
      url: 'https://fixture.invalid/playlist.m3u8',
      stale: () => stale,
      prepareOnly: false,
      resumePosition: () => audio.currentTime,
      onManifest: () => calls.push('manifest'),
      onFailure(position, failure) {
        positions.push(position);
        failures.push(failure);
        calls.push('refresh');
      },
    },
    (_audio, current, expired) => {
      timeout = () => {
        if (current()) expired();
      };
      return () => {
        timeout = null;
      };
    },
  );
  return {
    slot,
    calls,
    positions,
    failures,
    expire() {
      timeout?.();
    },
    manifest() {
      callbacks.get(Hls.Events.MANIFEST_PARSED)();
    },
    emit(type = 'network', fatal = true, extra = {}) {
      const code =
        { network: Hls.ErrorTypes.NETWORK_ERROR, media: Hls.ErrorTypes.MEDIA_ERROR }[type] ?? type;
      callbacks.get(Hls.Events.ERROR)('error', { type: code, fatal, ...extra });
    },
  };
}
test('HLS failure retries once and then releases the worker before forcing URL recovery', () => {
  const h = hlsFixture();
  h.emit();
  h.emit();
  h.emit();
  assert.deepEqual(h.calls, ['reload', 'destroy', 'refresh']);
  assert.equal(h.slot.current, null);
});
test('HLS decoder failure has a bounded recovery and nonfatal errors do not use the budget', () => {
  const h = hlsFixture();
  h.emit('network', false);
  h.emit('media');
  h.emit('media');
  assert.deepEqual(h.calls, ['recover', 'destroy', 'refresh']);
});
test('An HLS recovery exception cannot leave playback pending forever', () => {
  const h = hlsFixture({ throws: true });
  h.emit();
  assert.deepEqual(h.calls, ['reload', 'destroy', 'refresh']);
});
test('Late HLS responses cannot start or refresh a replaced source', () => {
  for (const stale of [true, false]) {
    const h = hlsFixture({ stale });
    if (!stale) h.slot.current = {};
    h.emit();
    h.manifest();
    h.expire();
    assert.deepEqual(h.calls, []);
  }
});
test('Synchronous attachment failure releases the source and disables late events', () => {
  const h = hlsFixture({ attachThrows: true });
  h.manifest();
  h.expire();
  assert.deepEqual(h.calls, ['destroy', 'refresh']);
  assert.equal(h.slot.current, null);
});
test('A later source change or pause cancels a scheduled stall recovery', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const change of ['source', 'request', 'pause']) {
    const h = stalledFixture(t);
    h.schedule();
    if (change === 'source') h.audio.currentSrc = 'another';
    if (change === 'request') h.state.requestId = 2;
    if (change === 'pause') h.audio.paused = true;
    h.fire();
    assert.equal(h.recoveries(), 0);
  }
});
test('HLS detach preserves resume position and cleanup failures still reach URL recovery', () => {
  for (const destroyThrows of [false, true]) {
    const h = hlsFixture({ destroyThrows });
    h.emit('other');
    assert.deepEqual(h.calls, ['destroy', 'refresh']);
    assert.deepEqual(h.positions, [42]);
    assert.equal(h.slot.current, null);
  }
});

test('HLS startup without any manifest/error event still forces one source refresh', () => {
  const h = hlsFixture();
  h.expire();
  h.expire();
  assert.deepEqual(h.calls, ['destroy', 'refresh']);
  assert.deepEqual(h.positions, [42]);
  const stale = hlsFixture({ stale: true });
  stale.expire();
  assert.deepEqual(stale.calls, []);
});

test('Rejected HLS manifests fail immediately and preserve rate limiting', () => {
  for (const [code, reason] of [
    [403, 'network'],
    [429, 'rate-limit'],
  ]) {
    const h = hlsFixture();
    h.emit('network', true, { details: 'manifestLoadError', response: { code } });
    h.emit();
    assert.deepEqual(h.calls, ['destroy', 'refresh']);
    assert.deepEqual(h.failures, [reason]);
  }
});
