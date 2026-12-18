import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { createDesktopApi, type DesktopTransport } from '../shared/bridge/desktopApi';
import { toDesktopMediaUrl } from '../shared/utils/formatters';
import type { TemporaryAudioStorage } from '../shared/types';
import type { NativeOfflineStorage } from '../shared/types/offlineCache';

if (isTauri()) {
  type Listener = Parameters<DesktopTransport['on']>[1];
  const listeners = new Map<string, Set<Listener>>();
  const dispatch = (channel: string, args: unknown[]) => {
    for (const listener of listeners.get(channel) ?? []) listener(null, ...args);
  };
  const ready = listen<{ channel: string; args: unknown[] }>('soso:desktop-event', ({ payload }) =>
    dispatch(payload.channel, payload.args),
  );
  const request = async (command: string, channel: string, args: unknown[]) => {
    await ready;
    return invoke(command, {
      channel,
      args: args.map((value) => (value === undefined ? null : value)),
      missing: args.flatMap((value, index) => (value === undefined ? [index] : [])),
    });
  };
  const nativeWindow = getCurrentWindow();
  const api = createDesktopApi({
    async invoke(channel, ...args) {
      if (nativeWindow.label === 'widget' && channel === 'widget:toggle') {
        await request('desktop_request', 'widget:close', []);
        return false;
      }
      const result = await request('desktop_request', channel, args);
      if (channel === 'music:offlineAudioUrl' && typeof result === 'string') {
        return toDesktopMediaUrl(result);
      }
      return result;
    },
    send: (channel, ...args) => {
      void request('desktop_message', channel, args).catch(console.error);
    },
    on: (channel, handler) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(handler);
    },
    removeListener: (channel, handler) => {
      const callbacks = listeners.get(channel);
      callbacks?.delete(handler);
      if (callbacks?.size === 0) listeners.delete(channel);
    },
  });
  api.temporaryAudio = {
    async download(url, requestId, maxBytes) {
      const file = (await request('desktop_request', 'temporaryAudio:download', [
        url,
        requestId,
        maxBytes,
      ])) as Awaited<ReturnType<TemporaryAudioStorage['download']>>;
      return { ...file, url: toDesktopMediaUrl(file.url) };
    },
    cancel: (requestId) =>
      request('desktop_request', 'temporaryAudio:cancel', [requestId]).then(() => undefined),
    remove: (fileId) =>
      request('desktop_request', 'temporaryAudio:remove', [fileId]).then(() => undefined),
  };
  const offline = <T>(action: string, ...args: unknown[]): Promise<T> =>
    request('desktop_request', `offline:${action}`, args) as Promise<T>;
  api.offlineStorage = {
    isMigrated: () => offline('isMigrated'),
    finishMigration: (pendingRemovals) => offline('finishMigration', pendingRemovals),
    begin: (key, legacy) => offline('begin', key, legacy),
    download: (url, requestId) => offline('download', url, requestId),
    append: (ticket, part, bytes) =>
      invoke('offline_cache_chunk', bytes, {
        headers: { 'x-soso-offline-id': ticket, 'x-soso-offline-part': part },
      }),
    commit: (ticket, metadata, fileId) => offline('commit', ticket, { metadata, fileId }),
    cancel: (ticket, fileId) => offline('cancel', ticket, fileId),
    async get(key) {
      const entry = await offline<Awaited<ReturnType<NativeOfflineStorage['get']>>>('get', key);
      return (
        entry && {
          audio: toDesktopMediaUrl(entry.audio),
          cover: entry.cover ? toDesktopMediaUrl(entry.cover) : null,
        }
      );
    },
    list: () => offline('list'),
    keys: () => offline('keys'),
    stats: () => offline('stats'),
    remove: (key) => offline('remove', key),
    clear: () => offline('clear'),
  };
  window.desktopAPI = api;
  if (nativeWindow.label === 'main') {
    document.addEventListener('auxclick', (event) => {
      if (event.button !== 3 && event.button !== 4) return;
      event.preventDefault();
      dispatch(event.button === 3 ? 'nav:goBack' : 'nav:goForward', []);
    });
  }
}
