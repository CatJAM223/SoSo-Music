import assert from 'node:assert/strict';
import test from 'node:test';
import { hookRuntime } from './helpers/hookRuntime.mjs';

function fixture() {
  const calls = [];
  const request =
    (source) =>
    (...args) =>
      new Promise((resolve, reject) => {
        calls.push({ source, args, resolve, reject });
      });
  const hook = hookRuntime(new URL('../src/shared/hooks/useGuitarData.ts', import.meta.url), {
    '../bridge/platformBridge': {
      platformBridge: {
        getChords: request('chords'),
        getSongsterrTab: request('tabs'),
      },
    },
  });
  const render = (id, duration = 0) =>
    hook.render({
      track: id ? { id, title: id, artist: { name: 'Artist' } } : null,
      duration,
    });
  return { hook, calls, render };
}

test('Guitar ignores old replies and still displays tabs when chords fail', async () => {
  const { hook, calls, render } = fixture();
  render('previous');
  render('current');
  calls[2].reject(Error('No chords'));
  calls[3].resolve({ songId: 2 });
  await hook.flush();
  for (const call of calls.slice(0, 2)) call.resolve('stale');
  const state = await hook.flush();
  assert.equal(state.chordsData, null);
  assert.equal(state.songsterrData.songId, 2);
  assert.equal(state.loadingChords, false);
  hook.unmount();
});

test('Guitar data is independent of measured duration and closing cancels pending updates', async () => {
  const { hook, calls, render } = fixture();
  render('song');
  render('song');
  render('song', 180);
  assert.deepEqual(
    calls.map((call) => call.source),
    ['chords', 'tabs'],
  );
  render(null);
  hook.unmount();
  for (const call of calls) call.resolve('late');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(hook.lateUpdates(), 0);
});
