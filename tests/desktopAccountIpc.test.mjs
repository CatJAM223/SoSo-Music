import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopApi } from '../src/shared/bridge/desktopApi.ts';

test('Tauri routes each YouTube account operation and disposes listeners independently', async () => {
  const listeners = new Map();
  const commands = [];
  const api = createDesktopApi({
    invoke: async (channel) => commands.push(channel),
    on: (channel, cb) => listeners.set(channel, cb),
    removeListener: (channel, cb) => {
      assert.equal(listeners.get(channel), cb);
      listeners.delete(channel);
    },
  });
  await api.getYouTubeAccountStatus();
  await api.connectYouTubeAccount();
  await api.refreshYouTubeSession();
  await api.importYouTubeSession();
  await api.disconnectYouTubeAccount();
  assert.deepEqual(commands, [
    'youtube:accountStatus',
    'youtube:connectAccount',
    'youtube:refreshSession',
    'youtube:importSession',
    'youtube:disconnectAccount',
  ]);
  const off = api.onYouTubeAccountConnected(() => {});
  assert.ok(listeners.has('youtube:accountConnected'));
  off();
  assert.equal(listeners.size, 0);
});
