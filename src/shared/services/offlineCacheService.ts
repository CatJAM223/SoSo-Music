import { readBoundedAudioBlob } from './audioCacheService.ts';
import type { Track } from '../types/index.ts';
import type {
  CachedTrackMeta as OfflineTrackMetadata,
  NativeOfflineStorage,
  OfflineCacheStats,
} from '../types/offlineCache.ts';
export type CachedTrackMeta = OfflineTrackMetadata;

// Read the old downloads and removal journal once, then use the native SQLite index.
const DB_NAME = 'soso_offline_cache';
const DB_VERSION = 3;
const STORE_NAME = 'cached_tracks';
const META_STORE = 'cached_track_index';
const REMOVAL_STORE = 'pending_file_removals';

type OfflineSource = NonNullable<Track['source']>;
const SOURCE_PREFIX = { soundcloud: 'sc_', youtube: 'yt_', deezer: 'dz_' } as const;

function offlineSource(trackId: string, source?: string): OfflineSource {
  const id = trackId.toLowerCase();
  if (id.startsWith('sc_')) return 'soundcloud';
  if (id.startsWith('yt_')) return 'youtube';
  if (id.startsWith('dz_')) return 'deezer';
  return source === 'youtube' || source === 'deezer' ? source : 'soundcloud';
}

export function offlineTrackKey(trackId: string | number, source?: string): string {
  const id = String(trackId);
  const prefix = SOURCE_PREFIX[offlineSource(id, source)];
  return id.toLowerCase().startsWith(prefix) ? prefix + id.slice(prefix.length) : prefix + id;
}

interface CachedTrackRecord extends CachedTrackMeta {
  blob: Blob;
  coverBlob?: Blob;
}

type CachedTrackIndex = CachedTrackMeta & {
  cacheKey: string;
  audioKeys: string[];
};

export function toMetaRecord(record: Partial<CachedTrackRecord>): CachedTrackMeta {
  const trackId = String(record.trackId ?? '');
  return {
    ...(record.nativeStored ? { nativeStored: true, nativeFileId: record.nativeFileId } : {}),
    trackId,
    title: record.title || 'Untitled',
    artist: record.artist || 'Artist',
    album: record.album || '',
    coverUrl: record.coverUrl || '',
    duration: Number(record.duration) || 0,
    source: offlineSource(trackId, record.source),
    sizeBytes: Number(record.sizeBytes) || 0,
    cachedAt: record.cachedAt || new Date().toISOString(),
  };
}

let dbInstance: IDBDatabase | null = null;
let openingDB: Promise<IDBDatabase> | null = null;
const MAX_COVER_BYTES = 5 * 1024 * 1024;
const changeListeners = new Set<() => void>();
const downloads = new Map<string, AbortController>();
const operations = new Map<string, AbortController>();
const MAX_OFFLINE_BYTES = 100 * 1024 * 1024;

export function subscribeOfflineCacheChanges(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}
function notifyCacheChanged(): void {
  changeListeners.forEach((listener) => {
    try {
      listener();
    } catch {}
  });
}

function getDB(): Promise<IDBDatabase> {
  if (dbInstance) return Promise.resolve(dbInstance);
  if (openingDB) return openingDB;

  openingDB = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      return reject(new Error('IndexedDB is not supported'));
    }

    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const request = event.target as IDBOpenDBRequest;
      const db = request.result;
      const tx = request.transaction!;

      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'trackId' });
      }
      const index = db.createObjectStore(META_STORE, { keyPath: 'cacheKey' });
      db.createObjectStore(REMOVAL_STORE);
      if (db.objectStoreNames.contains('cached_meta')) db.deleteObjectStore('cached_meta');
      if (event.oldVersion > 0) {
        // v2 metadata contained overlapping aliases. Rebuild it from actual audio rows,
        // keeping their original physical keys so migration does not copy any blobs.
        const request = tx.objectStore(STORE_NAME).openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const audioKey = String(cursor.primaryKey);
          const meta = toMetaRecord({ ...cursor.value, trackId: audioKey });
          const cacheKey = offlineTrackKey(audioKey, meta.source);
          const previous = index.get(cacheKey);
          previous.onsuccess = () => {
            const current: CachedTrackIndex | undefined = previous.result;
            const preferred =
              !current ||
              meta.cachedAt > current.cachedAt ||
              (meta.cachedAt === current.cachedAt && audioKey === cacheKey);
            const audioKeys = current?.audioKeys ?? [];
            if (preferred) audioKeys.unshift(audioKey);
            else audioKeys.push(audioKey);
            index.put({
              ...(preferred ? meta : current),
              trackId: cacheKey,
              cacheKey,
              audioKeys,
            } satisfies CachedTrackIndex);
            cursor.continue();
          };
        };
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      dbInstance = db;
      const forgetConnection = () => {
        if (dbInstance === db) dbInstance = null;
      };
      db.onclose = forgetConnection;
      db.onversionchange = () => {
        db.close();
        forgetConnection();
      };
      resolve(db);
    };

    req.onerror = () => reject(req.error);
  }).finally(() => {
    openingDB = null;
  });
  return openingDB;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function reportCacheFailure(error: unknown): void {
  console.warn('[OfflineCache] Storage operation failed', error);
}

async function sniffAudioMime(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const bytes = new Uint8Array(reader.result as ArrayBuffer);
          if (bytes.length < 12) return resolve(null);
          const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
          // MP3 with ID3 tag
          if (ascii(0, 3) === 'ID3') return resolve('audio/mpeg');
          // ADTS AAC frame: sync 11111111 1111xxxx with layer bits 00
          if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) return resolve('audio/aac');
          // Raw MP3 frame sync
          if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return resolve('audio/mpeg');
          // MP4 / M4A / fMP4 (CMAF) container
          const tag48 = ascii(4, 8);
          if (
            tag48 === 'ftyp' ||
            tag48 === 'styp' ||
            tag48 === 'moov' ||
            tag48 === 'moof' ||
            tag48 === 'sidx'
          ) {
            return resolve('audio/mp4');
          }
          // OGG / FLAC / WAV
          if (ascii(0, 4) === 'OggS') return resolve('audio/ogg');
          if (ascii(0, 4) === 'fLaC') return resolve('audio/flac');
          if (ascii(0, 4) === 'RIFF') return resolve('audio/wav');
          // WebM / Matroska (EBML)
          if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
            return resolve('audio/webm');

          // Known garbage: HTML / XML / JSON / plain-text error responses
          const head = ascii(0, Math.min(bytes.length, 48)).toLowerCase();
          if (
            head.startsWith('<!doctype') ||
            head.startsWith('<html') ||
            head.startsWith('<?xml') ||
            head.startsWith('{') ||
            head.startsWith('[') ||
            head.includes('<br') ||
            head.includes('error')
          ) {
            return resolve(null);
          }

          // Mostly-printable text is also not audio
          let printable = 0;
          const sample = bytes.slice(0, Math.min(bytes.length, 32));
          for (const b of sample) {
            if (b >= 0x20 && b <= 0x7e) printable++;
          }
          resolve(printable / sample.length < 0.85 ? 'application/octet-stream' : null);
        } catch {
          resolve(null);
        }
      };
      reader.onerror = () => resolve(null);
      reader.readAsArrayBuffer(blob.slice(0, 64));
    } catch {
      resolve(null);
    }
  });
}

const BINARY_CHUNK_SIZE = 256 * 1024;
const legacyImports = new Map<string, Promise<void>>();
let migration: Promise<void> | undefined;
let migrationComplete = false;

function nativeStorage(): NativeOfflineStorage | undefined {
  return typeof window !== 'undefined' ? window.desktopAPI?.offlineStorage : undefined;
}

async function uploadBlob(
  storage: NativeOfflineStorage,
  ticket: string,
  part: 'audio' | 'cover',
  blob: Blob,
  signal?: AbortSignal,
): Promise<void> {
  for (let offset = 0; offset < blob.size; offset += BINARY_CHUNK_SIZE) {
    signal?.throwIfAborted();
    const bytes = await blob.slice(offset, offset + BINARY_CHUNK_SIZE).arrayBuffer();
    signal?.throwIfAborted();
    await storage.append(ticket, part, bytes);
  }
}

async function legacyAudio(entry: CachedTrackIndex): Promise<CachedTrackRecord | undefined> {
  const db = await getDB();
  for (const key of entry.audioKeys) {
    const record: CachedTrackRecord | undefined = await requestResult(
      db.transaction(STORE_NAME).objectStore(STORE_NAME).get(key),
    );
    if (!record) continue;
    const file =
      record.nativeFileId && (await window.desktopAPI?.getOfflineAudioUrl?.(record.nativeFileId));
    if (file) return record;
    if (
      record.blob?.size >= 20000 &&
      record.blob.size <= MAX_OFFLINE_BYTES &&
      (await sniffAudioMime(record.blob))
    ) {
      return { ...record, nativeFileId: undefined };
    }
  }
}

function importLegacyTrack(storage: NativeOfflineStorage, entry: CachedTrackIndex): Promise<void> {
  const pending = legacyImports.get(entry.cacheKey);
  if (pending) return pending;
  const job = (async () => {
    const ticket = await storage.begin(entry.cacheKey, true);
    if (!ticket) return;
    let committed = false;
    try {
      const record = await legacyAudio(entry);
      if (!record) return;
      if (!record.nativeFileId) await uploadBlob(storage, ticket, 'audio', record.blob);
      const cover = record.coverBlob;
      if (cover && cover.size <= MAX_COVER_BYTES) await uploadBlob(storage, ticket, 'cover', cover);
      committed = await storage.commit(
        ticket,
        toMetaRecord({ ...record, trackId: entry.cacheKey }),
        record.nativeFileId,
      );
      if (!committed) throw new Error('Offline cache migration did not commit');
    } finally {
      if (!committed) await storage.cancel(ticket).catch(reportCacheFailure);
    }
  })().finally(() => legacyImports.delete(entry.cacheKey));
  legacyImports.set(entry.cacheKey, job);
  return job;
}

async function offlineMigrationComplete(storage: NativeOfflineStorage): Promise<boolean> {
  if (!migrationComplete && (await storage.isMigrated())) migrationComplete = true;
  return migrationComplete;
}

function migrateOfflineIndex(storage: NativeOfflineStorage): Promise<void> {
  if (!migration) {
    migration = (async () => {
      if (await offlineMigrationComplete(storage)) return;
      const db = await getDB();
      const entries: CachedTrackIndex[] = await requestResult(
        db.transaction(META_STORE).objectStore(META_STORE).getAll(),
      );
      for (const entry of entries) await importLegacyTrack(storage, entry);
      const pending = await requestResult(
        db.transaction(REMOVAL_STORE).objectStore(REMOVAL_STORE).getAllKeys(),
      );
      await storage.finishMigration(pending.filter((id): id is string => typeof id === 'string'));
      migrationComplete = true;
      notifyCacheChanged();
    })().catch((error) => {
      migration = undefined;
      throw Object.assign(new Error('Unable to migrate saved offline tracks'), { cause: error });
    });
  }
  return migration;
}

async function findOfflineTrack(storage: NativeOfflineStorage, key: string) {
  const cached = await storage.get(key);
  if (cached || (await offlineMigrationComplete(storage))) return cached;
  const db = await getDB();
  const entry: CachedTrackIndex | undefined = await requestResult(
    db.transaction(META_STORE).objectStore(META_STORE).get(key),
  );
  if (entry) {
    await importLegacyTrack(storage, entry);
    void migrateOfflineIndex(storage).catch(reportCacheFailure);
  }
  return storage.get(key);
}

async function downloadNativeTrack(
  storage: NativeOfflineStorage,
  track: Track,
  streamUrl: string,
  onProgress?: (progress: number) => void,
  externalSignal?: AbortSignal,
): Promise<boolean> {
  const trackId = String(track?.id ?? '');
  if (!trackId || !streamUrl || externalSignal?.aborted) return false;
  const source = offlineSource(trackId, track.source);
  const key = offlineTrackKey(trackId, source);
  if (downloads.has(key)) return false;
  const controller = new AbortController();
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, controller.signal])
    : controller.signal;
  downloads.set(key, controller);
  const api = window.desktopAPI;
  let ticket: string | null = null;
  let fileId: string | undefined;
  let committed = false;
  try {
    await migrateOfflineIndex(storage);
    signal.throwIfAborted();
    ticket = await storage.begin(key);
    if (!ticket) return false;
    const requestId = crypto.randomUUID();
    const cancel = () => {
      void api?.cancelAudioDownload?.(requestId);
    };
    const unsubscribe = api?.onAudioDownloadProgress?.((event) => {
      if (event.requestId !== requestId) return;
      const fraction =
        event.fraction ?? (event.totalBytes > 0 ? event.receivedBytes / event.totalBytes : 0);
      onProgress?.(0.18 + Math.min(1, Math.max(0, fraction)) * 0.62);
    });
    try {
      signal.throwIfAborted();
      signal.addEventListener('abort', cancel, { once: true });
      fileId = (await storage.download(streamUrl, requestId)).id;
    } finally {
      signal.removeEventListener('abort', cancel);
      unsubscribe?.();
    }
    signal.throwIfAborted();
    onProgress?.(0.88);
    const artist = typeof track.artist === 'object' ? track.artist?.name : track.artist;
    const album = typeof track.album === 'object' ? track.album?.title : track.album;
    const coverUrl =
      track.cover_url ||
      track.album?.cover_medium ||
      track.album?.cover_xl ||
      track.album?.cover ||
      '';
    if (/^https?:\/\//i.test(coverUrl)) {
      try {
        const coverSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        const response = await fetch(coverUrl, { cache: 'force-cache', signal: coverSignal });
        const cover =
          response.ok && (await readBoundedAudioBlob(response, MAX_COVER_BYTES, coverSignal));
        if (cover) await uploadBlob(storage, ticket, 'cover', cover, coverSignal);
      } catch (error) {
        signal.throwIfAborted();
        console.debug('[OfflineCache] Cover unavailable:', error);
      }
    }
    signal.throwIfAborted();
    onProgress?.(0.94);
    committed = await storage.commit(
      ticket,
      toMetaRecord({
        trackId: key,
        source,
        title: track.title,
        artist,
        album,
        coverUrl,
        duration: track.duration,
      }),
      fileId,
    );
    if (!committed) return false;
    notifyCacheChanged();
    onProgress?.(1);
    return true;
  } catch (error) {
    if (!signal.aborted) console.error('[OfflineCache] Native download failed:', error);
    return false;
  } finally {
    if (ticket && !committed) await storage.cancel(ticket, fileId).catch(reportCacheFailure);
    if (downloads.get(key) === controller) downloads.delete(key);
  }
}

export const offlineCacheService = {
  beginDownload(
    trackId: string | number,
    source?: string,
  ): { signal: AbortSignal; finish: () => void } {
    const id = offlineTrackKey(trackId, source);
    operations.get(id)?.abort();
    const controller = new AbortController();
    operations.set(id, controller);
    return {
      signal: controller.signal,
      finish: () => {
        if (operations.get(id) === controller) operations.delete(id);
      },
    };
  },
  ownsUrl(url: string): boolean {
    return /^(?:media:\/\/offline\/|http:\/\/127\.0\.0\.1:\d+\/file\/offline\/)[a-f0-9-]{36}\.(?:mp4|mp3|webm|ogg|aac|flac|wav|bin)$/.test(
      url,
    );
  },
  async getCachedTrackKeys(): Promise<string[]> {
    const storage = nativeStorage();
    if (!storage) return [];
    await migrateOfflineIndex(storage).catch(reportCacheFailure);
    return storage.keys();
  },
  cacheTrack(
    track: Track,
    streamUrl: string,
    onProgress?: (progress: number) => void,
    signal?: AbortSignal,
  ) {
    const storage = nativeStorage();
    return storage
      ? downloadNativeTrack(storage, track, streamUrl, onProgress, signal)
      : Promise.resolve(false);
  },
  async getCachedTrackUrl(trackId: string | number, source?: string): Promise<string | null> {
    const storage = nativeStorage();
    if (!storage) return null;
    return findOfflineTrack(storage, offlineTrackKey(trackId, source))
      .then((entry) => entry?.audio ?? null)
      .catch(() => null);
  },
  async getCachedCoverUrl(
    trackId: string | number,
    isCurrent = () => true,
    source?: string,
  ): Promise<string | null> {
    const storage = nativeStorage();
    if (!storage) return null;
    if (!isCurrent()) return null;
    const entry = await findOfflineTrack(storage, offlineTrackKey(trackId, source)).catch(
      () => null,
    );
    return isCurrent() ? (entry?.cover ?? null) : null;
  },
  async getAllCachedTracks(): Promise<CachedTrackMeta[]> {
    const storage = nativeStorage();
    if (!storage) return [];
    await migrateOfflineIndex(storage).catch(reportCacheFailure);
    return storage.list().catch(() => []);
  },
  async getCacheStats(): Promise<OfflineCacheStats> {
    const storage = nativeStorage();
    if (!storage) return { count: 0, totalBytes: 0, formattedSize: '0 MB', pendingRemovals: 0 };
    await migrateOfflineIndex(storage).catch(reportCacheFailure);
    return storage
      .stats()
      .catch(() => ({ count: 0, totalBytes: 0, formattedSize: '0 MB', pendingRemovals: 0 }));
  },
  async removeCachedTrack(trackId: string | number, source?: string): Promise<boolean> {
    const storage = nativeStorage();
    if (!storage) return false;
    const key = offlineTrackKey(trackId, source);
    operations.get(key)?.abort();
    downloads.get(key)?.abort();
    try {
      await migrateOfflineIndex(storage);
      const complete = await storage.remove(key);
      notifyCacheChanged();
      return complete;
    } catch {
      return false;
    }
  },
  async clearCache(): Promise<boolean> {
    const storage = nativeStorage();
    if (!storage) return false;
    for (const controller of operations.values()) controller.abort();
    operations.clear();
    for (const controller of downloads.values()) controller.abort();
    downloads.clear();
    try {
      await migrateOfflineIndex(storage);
      const complete = await storage.clear();
      notifyCacheChanged();
      return complete;
    } catch {
      return false;
    }
  },
};
