import { Console } from 'node:console';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { BrowserWindow, IpcMain } from 'electron';
import { initializeRustCompute } from '../../shared/compute/waveSongMatrix';
import { setLocale } from '../../shared/i18n/locale';
import { DatabaseManager } from './db';
import { loadNativeLibrary } from './db/nativeLibrary';
import { registerCatalogHandlers } from './ipc/catalogHandlers';
import { registerHistoryHandlers } from './ipc/historyHandlers';
import { registerLibraryHandlers } from './ipc/libraryHandlers';
import { registerLibraryTasteHandlers } from './ipc/libraryTasteHandlers';
import { registerLyricsHandlers } from './ipc/lyricsHandlers';
import { registerPlaylistHandlers } from './ipc/playlistHandlers';
import { registerTastePolicyHandlers } from './ipc/tastePolicyHandlers';
import { registerWaveHandlers } from './ipc/waveHandlers';
import { LastFmService } from './services/lastfm';
import { LastFmKeyStore } from './services/lastfmKeyStore';
import { LibraryTasteService } from './services/libraryTaste';
import { PlaybackLogger } from './services/playbackLogger';
import { playbackRouteLog } from './services/playbackRoute';
import { configureRecordingCatalog } from './services/recordingCatalog';
import { TauriYouTubeResolver } from './services/tauriYouTubeResolver';
import { WaveEngine } from './services/waveEngine';
import { YouTubeMusicService } from './services/youtubeMusic';
import { ZapretService } from './services/zapretService';

const write = process.stdout.write.bind(process.stdout);
globalThis.console = new Console(process.stderr, process.stderr);
const outbound = (packet: object) => write(JSON.stringify(packet) + '\n');
const emit = (event: string, ...args: unknown[]) => outbound({ event, target: 'main', args });

type Handler = Parameters<IpcMain['handle']>[1];
type Packet = { id: number; owner: string; channel: string; args: unknown[]; missing: number[] };
type NativeReply = { nativeId: number; result?: Record<string, unknown>; error?: string };

// Match the event subset shared by the existing handlers and their cancellation registries.
async function serve(profile: string, resources: string) {
  let nativeSequence = 0;
  const nativeReplies = new Map<number, (packet: NativeReply) => void>();
  let dispatch: ((packet: Packet) => void) | undefined;
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    let packet: Packet | NativeReply;
    try {
      packet = JSON.parse(line);
    } catch {
      return;
    }
    if ('nativeId' in packet) nativeReplies.get(packet.nativeId)?.(packet);
    else dispatch?.(packet);
  });
  const nativeRequest = <T extends object>(
    operation: string,
    payload: object = {},
    deadline = 12000,
  ) =>
    new Promise<T>((resolve, reject) => {
      if (nativeReplies.size >= 8) {
        reject(Error('Native desktop request limit exceeded'));
        return;
      }
      const nativeId = ++nativeSequence;
      const timer = setTimeout(() => {
        nativeReplies.delete(nativeId);
        reject(Error('Native desktop request timed out'));
      }, deadline);
      nativeReplies.set(nativeId, (packet) => {
        clearTimeout(timer);
        nativeReplies.delete(nativeId);
        if (packet.result && !packet.error) resolve(packet.result as T);
        else reject(Error(packet.error || 'Invalid native desktop response'));
      });
      outbound({ nativeId, operation, ...payload });
    });
  const handlers = new Map<string, Handler>();
  const port = {
    handle(channel: string, handler: Handler) {
      if (handlers.has(channel)) throw new Error('Already registered: ' + channel);
      handlers.set(channel, handler);
    },
  } as IpcMain;
  const owner = new EventEmitter();
  owner.setMaxListeners(0);
  let stopping = false;
  const sender = Object.assign(owner, {
    isDestroyed: () => stopping,
    send: emit,
    mainFrame: {},
  });
  const getWindow = () => mainWindow;
  const mainWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => stopping,
    // Rust restores the main window when delivering foreground requests.
    isMinimized: () => false,
    show: () => {},
    focus: () => {},
    webContents: sender,
  }) as unknown as BrowserWindow;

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
  );
  YouTubeMusicService.setAccountResolver((id, options) => account.resolve(id, options));
  YouTubeMusicService.setAccountVideoResolver((id) => account.resolveVideo(id));
  port.handle('internal:youtubeCookies', (_event, cookies) => account.setCookies(cookies));
  port.handle('internal:youtubeRefresh', () => account.refresh());

  if (!(await initializeRustCompute(await fs.readFile(path.join(resources, 'soso-core.wasm')))))
    throw new Error('Unable to initialize the SoSo Music Rust core');
  const databasePath = path.join(profile, 'soso_music.sqlite');
  const database = new DatabaseManager(databasePath, loadNativeLibrary(resources));
  await database.init();
  if (!database.getDb()) throw new Error('Unable to open the SoSo Music library');
  const lastFmKey = new LastFmKeyStore(profile);
  try {
    LastFmService.configureApiKey(lastFmKey.read());
  } catch {
    PlaybackLogger.warn('[Last.fm] Could not read local API key configuration');
  }
  const taste = new LibraryTasteService(
    () => database.getDb(),
    () => database.save(),
    undefined,
    undefined,
    () => LastFmService.hasApiKey(),
    () => database.getLibraryTasteRevision(),
  );
  WaveEngine.setTasteProvider(taste);
  database.setLibraryTasteChangedHandler(() => taste.libraryChanged());
  database.setPersistenceStatusHandler((status) => emit('library:persistenceStatus', status));
  configureRecordingCatalog(database.recordings, () => emit('library:recordingAliasesChanged'));
  taste.start();

  registerCatalogHandlers(port, database);
  registerWaveHandlers(port, database);
  registerLibraryHandlers(port, database);
  registerPlaylistHandlers(port, database);
  registerHistoryHandlers(port, database);
  registerLyricsHandlers(port, database);
  registerTastePolicyHandlers(port, getWindow, database, () => {
    taste.cancel();
    taste.libraryChanged();
  });
  registerLibraryTasteHandlers(port, getWindow, taste, {
    status: () => ({ configured: LastFmService.hasApiKey() }),
    save: (value) => {
      const key = lastFmKey.save(value);
      taste.cancel();
      LastFmService.configureApiKey(key);
      if (key) taste.start();
      return { configured: Boolean(key) };
    },
  });
  port.handle('library:persistenceStatus', () => database.getPersistenceStatus());
  port.handle('db:getStats', () => database.getStatsSummary());
  port.handle('db:getSmartPlaylist', (_event, kind) => database.getSmartPlaylist(kind));
  port.handle('app:findZapret', () => ZapretService.findListGeneral());
  port.handle('app:applyZapret', () => ZapretService.addDomainsToList());
  port.handle('internal:zapretList', (_event, file) => ZapretService.selectCustomFile(file));

  port.handle('internal:exportLibrary', () => database.exportData());
  port.handle('internal:importLibrary', (_event, data) => database.importData(data));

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
  port.handle('internal:export', async (_event, file) => {
    const result = database.exportData();
    if (!result.success) return result;
    try {
      await fs.writeFile(file, JSON.stringify(result.payload, null, 2));
      return { success: true, filePath: file, stats: result.stats };
    } catch (error) {
      return { success: false, error: 'FILE_WRITE_ERROR', message: (error as Error).message };
    }
  });
  port.handle('internal:import', async (_event, file) => {
    try {
      return database.importData(await fs.readFile(file, 'utf8'));
    } catch (error) {
      return { success: false, error: 'FILE_READ_ERROR', message: (error as Error).message };
    }
  });
  port.handle('internal:save', () => database.flushPending());

  const event = { sender, senderFrame: sender.mainFrame } as unknown as Parameters<Handler>[0];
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
    mainWindow.emit('closed');
    stopping = true;
    taste.cancel();
    database.getDb()?.close();
    process.exit(0);
  });
  outbound({ ready: true });
}

PlaybackLogger.useProfile(process.argv[2]);
serve(process.argv[2], process.argv[3]).catch((error: Error) => {
  process.exitCode = 1;
  write(JSON.stringify({ error: error.message }) + '\n', () => process.exit(1));
});
