import { Console } from 'node:console';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { DesktopCommand } from './ipc/desktopCommand';
import { initializeRustCompute } from '../../shared/compute/waveSongMatrix';
import { setLocale } from '../../shared/i18n/locale';
import { LibraryServiceReader } from './db';
import { openLibraryReader } from './db/nativeLibrary';
import { registerCatalogHandlers } from './ipc/catalogHandlers';
import { registerLibraryTasteHandlers } from './ipc/libraryTasteHandlers';
import { registerGuitarHandlers } from './ipc/guitarHandlers';
import { registerWaveHandlers } from './ipc/waveHandlers';
import { registerTasteProfileHandler } from './ipc/tastePolicyHandlers';
import { LastFmService } from './services/lastfm';
import {
  setDesktopFetch,
  setDesktopNetworkRecovery,
  setYouTubeSessionReset,
} from './services/desktopFetch';
import { LastFmKeyStore } from './services/lastfmKeyStore';
import { LibraryTasteService } from './services/libraryTaste';
import { PlaybackLogger } from './services/playbackLogger';
import { playbackRouteLog } from './services/playbackRoute';
import { configureRecordingCatalog } from './services/recordingCatalog';
import { TauriYouTubeResolver } from './services/tauriYouTubeResolver';
import { createTauriProviderFetch, type ProviderResponse } from './services/tauriProviderFetch';
import { WaveEngine } from './services/waveEngine';
import { YouTubeMusicService } from './services/youtubeMusic';
import { ZapretService } from './services/zapretService';

const write = process.stdout.write.bind(process.stdout);
const privateMode = process.argv[4] === 'private';
globalThis.console = new Console(process.stderr, process.stderr);
const outbound = (packet: object) => write(JSON.stringify(packet) + '\n');
const emit = (event: string, ...args: unknown[]) => outbound({ event, target: 'main', args });

type Packet = { id: number; owner: string; channel: string; args: unknown[]; missing: number[] };
type NativeReply = { nativeId: number; result?: Record<string, unknown>; error?: string };
type LibraryNotice = { notice: 'library:changed'; tasteChanged: boolean };

// Match the event subset shared by the existing handlers and their cancellation registries.
async function serve(profile: string, resources: string) {
  let nativeSequence = 0;
  const nativeReplies = new Map<number, (packet: NativeReply) => void>();
  let dispatch: ((packet: Packet) => void) | undefined;
  let libraryChanged: ((tasteChanged: boolean) => void) | undefined;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    let packet: Packet | NativeReply | LibraryNotice;
    try {
      packet = JSON.parse(line);
    } catch {
      return;
    }
    if ('nativeId' in packet) nativeReplies.get(packet.nativeId)?.(packet);
    else if ('notice' in packet) libraryChanged?.(packet.tasteChanged === true);
    else dispatch?.(packet);
  });
  const nativeRequest = <T extends object>(
    operation: string,
    payload: object = {},
    deadline = 12000,
    signal?: AbortSignal,
  ) =>
    new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted();
      if (nativeReplies.size >= (operation === 'provider:fetch' ? 24 : 32)) {
        reject(Error('Native desktop request limit exceeded'));
        return;
      }
      const nativeId = ++nativeSequence;
      const cleanup = () => {
        nativeReplies.delete(nativeId);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      };
      const cancel = (error: unknown) => {
        cleanup();
        outbound({ nativeCancel: nativeId });
        reject(error);
      };
      const abort = () => cancel(signal?.reason ?? new DOMException('Cancelled', 'AbortError'));
      const timer = setTimeout(() => {
        cancel(Error('Native desktop request timed out'));
      }, deadline);
      nativeReplies.set(nativeId, (packet) => {
        cleanup();
        if (packet.result && !packet.error) resolve(packet.result as T);
        else reject(Error(packet.error || 'Invalid native desktop response'));
      });
      signal?.addEventListener('abort', abort, { once: true });
      outbound({ nativeId, operation, ...payload });
    });
  const handlers = new Map<string, DesktopCommand>();
  const port = {
    handle(channel: string, handler: DesktopCommand) {
      if (handlers.has(channel)) throw new Error('Already registered: ' + channel);
      handlers.set(channel, handler);
    },
  };
  const owner = new EventEmitter();
  owner.setMaxListeners(0);
  let stopping = false;
  const sender = Object.assign(owner, {
    isDestroyed: () => stopping,
    send: emit,
  });

  // Shared services can use fetch directly, outside the provider transport.
  // This process lives for one immutable privacy session.
  const denyFetch = async (): Promise<Response> => {
    throw new Error('Private mode');
  };
  if (privateMode) globalThis.fetch = denyFetch;
  const providerFetch = privateMode
    ? denyFetch
    : createTauriProviderFetch((request, signal) =>
        nativeRequest<ProviderResponse>('provider:fetch', request, 16_000, signal),
      );
  setDesktopFetch(providerFetch);
  setDesktopNetworkRecovery(async () => {
    await nativeRequest('provider:recover', {}, 2000);
  });
  const account = new TauriYouTubeResolver(
    () => {
      YouTubeMusicService.invalidateSessionCaches();
      emit('music:youtubeSessionReset');
    },
    (code) => {
      if (code.length > 2 * 1024 * 1024)
        return Promise.reject(Error('YouTube signature request limit exceeded'));
      return nativeRequest('youtube:evaluateSignature', { code });
    },
    async (playerId, cipher) => {
      const reply = await nativeRequest<{ url: string }>(
        'youtube:resolveTvMediaUrl',
        {
          playerId,
          cipher,
        },
        18_000,
      );
      return reply.url;
    },
    providerFetch,
  );
  setYouTubeSessionReset(async () => {
    account.resetPlaybackSession();
    emit('music:youtubeSessionReset');
  });
  YouTubeMusicService.setAccountResolver((id, options) => account.resolve(id, options));
  YouTubeMusicService.setAccountVideoResolver((id) => account.resolveVideo(id));
  port.handle('internal:youtubeCookies', (_event, cookies) => {
    const connected = account.setCookies(cookies);
    if (connected) account.warmUp();
    return connected;
  });
  port.handle('internal:youtubeRefresh', () => account.refresh());

  if (!(await initializeRustCompute(await fs.readFile(path.join(resources, 'soso-core.wasm')))))
    throw new Error('Unable to initialize the SoSo Music Rust core');
  const databasePath = path.join(profile, 'soso_music.sqlite');
  const database = new LibraryServiceReader(openLibraryReader(resources, databasePath));
  libraryChanged = (tasteChanged) => database.libraryChangedExternally(tasteChanged);
  const persist = async <T extends object>(operation: string, payload: object) => {
    const result = await nativeRequest<T>(operation, payload);
    database.libraryChangedExternally(false);
    return result;
  };
  const lastFmKey = new LastFmKeyStore(
    profile,
    process.platform === 'win32'
      ? async (operation, value) =>
          (await nativeRequest<{ value: string }>(operation, { value })).value
      : null,
  );
  try {
    LastFmService.configureApiKey(await lastFmKey.read());
  } catch {
    PlaybackLogger.warn('[Last.fm] Could not read local API key configuration');
  }
  const taste = new LibraryTasteService(
    () => database.db,
    {
      async put(key, genres) {
        await persist('library:storeGenres', { key, genres });
      },
      async setAutoAnalyze(enabled) {
        await persist('library:setAutoAnalyze', { enabled });
      },
    },
    undefined,
    undefined,
    () => !privateMode && LastFmService.hasApiKey(),
    () => database.getLibraryTasteRevision(),
  );
  WaveEngine.setTasteProvider(taste);
  database.setLibraryTasteChangedHandler(() => taste.libraryChanged());
  configureRecordingCatalog(
    database.recordings,
    () => emit('library:recordingAliasesChanged'),
    async (original, replacement) => {
      const { changed } = await persist<{ changed: boolean }>('library:linkRecordings', {
        original,
        replacement,
      });
      return changed;
    },
  );
  if (!privateMode) taste.start();

  registerCatalogHandlers(port, database);
  registerWaveHandlers(port, database);
  registerTasteProfileHandler(port, sender, database, taste);
  registerGuitarHandlers(port);
  registerLibraryTasteHandlers(port, sender, taste, {
    status: () => ({ configured: LastFmService.hasApiKey() }),
    save: async (value) => {
      const key = await lastFmKey.save(value);
      taste.cancel();
      LastFmService.configureApiKey(key);
      if (key && !privateMode) taste.start();
      return { configured: Boolean(key) };
    },
  });
  port.handle('app:findZapret', () => ZapretService.findListGeneral());
  port.handle('app:applyZapret', () => ZapretService.addDomainsToList());
  port.handle('internal:zapretList', (_event, file) => ZapretService.selectCustomFile(file));

  port.handle('app:setInterfaceLanguage', (_event, language) => {
    if (language !== 'ru' && language !== 'en')
      throw new TypeError('Unsupported interface language');
    setLocale(language);
  });
  port.handle('logger:logPlaybackEvent', (_event, payload) => {
    if (!payload || !payload.message) return;
    PlaybackLogger.log(payload.level || 'INFO', payload.message, payload.meta);
    const route = playbackRouteLog(payload.meta, (id) => YouTubeMusicService.getStreamRoute(id));
    if (route) PlaybackLogger.info(route);
  });
  port.handle('logger:getRecentLogs', (_event, limit) => PlaybackLogger.getRecentLogs(limit));
  let warmedYouTube = false;
  port.handle('music:warmYouTubePlayback', () => {
    if (warmedYouTube) return;
    warmedYouTube = true;
    void YouTubeMusicService.getVisitorData();
  });

  port.handle('internal:logPath', async () => {
    const location = PlaybackLogger.getLogFilePath();
    await fs.appendFile(location, '');
    return location;
  });
  const event = { sender };
  dispatch = async (packet) => {
    if (packet.owner !== 'main' || !Number.isSafeInteger(packet.id)) return;
    const { id, channel, args, missing } = packet;
    try {
      const handler = handlers.get(channel);
      if (!handler) throw new Error('Desktop action unavailable: ' + channel);
      for (const index of missing) if (index >= 0 && index < args.length) args[index] = undefined;
      const result = await handler(event, ...args);
      outbound({ id, result: result ?? null });
    } catch (error) {
      outbound({ id, error: error instanceof Error ? error.message : String(error) });
    }
  };
  lines.once('close', () => {
    owner.emit('destroyed');
    stopping = true;
    taste.cancel();
    database.db.close();
    process.exit(0);
  });
  outbound({ ready: true });
}

PlaybackLogger.useProfile(process.argv[2], privateMode);
serve(process.argv[2], process.argv[3]).catch((error: Error) => {
  process.exitCode = 1;
  write(JSON.stringify({ error: error.message }) + '\n', () => process.exit(1));
});
