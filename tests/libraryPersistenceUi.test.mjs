import test from 'node:test';
import assert from 'node:assert/strict';
import { hookRuntime } from './helpers/hookRuntime.mjs';

function fixture() {
  const window = new EventTarget(),
    toasts = [],
    notices = [];
  let listener, completeInitial;
  window.desktopAPI = {
    onLibraryPersistenceStatus: (callback) => {
      listener = callback;
      return () => (listener = null);
    },
    getLibraryPersistenceStatus: () => new Promise((resolve) => (completeInitial = resolve)),
  };
  const h = hookRuntime(
    new URL('../src/shared/hooks/useLibraryPersistenceNotifications.ts', import.meta.url),
    {},
    { window },
  );
  h.render({
    setToasts: (update) => {
      toasts.splice(0, toasts.length, ...update(toasts));
    },
    showToast: (...args) => notices.push(args),
  });
  return {
    window,
    h,
    toasts,
    notices,
    emit: (status) => listener(status),
    initial: (status) => completeInitial(status),
    hasListener: () => !!listener,
  };
}

test('Library save error stays visible; stale initial success cannot dismiss a newer error', async () => {
  const f = fixture();
  f.emit({ state: 'error', message: 'Disk full' });
  f.initial({ state: 'ready' });
  await f.h.flush();
  assert.equal(f.toasts.length, 1);
  assert.equal(f.toasts[0].message, 'Disk full');
  assert.equal(f.toasts[0].duration, 0);
  f.emit({ state: 'error', message: 'Disk disconnected' });
  assert.equal(f.toasts.length, 1);
  assert.equal(f.toasts[0].message, 'Disk disconnected');
  f.emit({ state: 'ready' });
  assert.equal(f.toasts.length, 0);
  f.h.unmount();
  assert.equal(f.hasListener(), false);
});

test('Startup recovery is reported once and subsequent desktop write failures are shown', async () => {
  const f = fixture();
  f.initial({ state: 'recovered' });
  await f.h.flush();
  assert.equal(f.notices.length, 1);
  f.emit({ state: 'recovered' });
  assert.equal(f.notices.length, 1);
  f.emit({ state: 'error', message: 'Storage unavailable' });
  assert.equal(f.toasts[0].message, 'Storage unavailable');
  f.h.unmount();
  assert.equal(f.hasListener(), false);
  assert.equal(f.toasts[0].message, 'Storage unavailable');
});

test('Late initial persistence status has no observer side effects after unmount', async () => {
  const f = fixture();
  f.h.unmount();
  f.initial({ state: 'error', message: 'late' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.toasts.length, 0);
});
