import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { createDesktopApi, type DesktopTransport } from '../shared/bridge/desktopApi';
import { toDesktopMediaUrl } from '../shared/utils/formatters';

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
      if (
        channel === 'music:downloadAudioBuffer' &&
        result &&
        typeof result === 'object' &&
        'audioBase64' in result &&
        typeof result.audioBase64 === 'string'
      ) {
        const binary = atob(result.audioBase64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        return bytes;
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
  window.electronAPI = api;
  if (nativeWindow.label === 'main') {
    document.addEventListener('auxclick', (event) => {
      if (event.button !== 3 && event.button !== 4) return;
      event.preventDefault();
      dispatch(event.button === 3 ? 'nav:goBack' : 'nav:goForward', []);
    });
  }
}
