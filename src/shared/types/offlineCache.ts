export interface CachedTrackMeta {
  trackId: string;
  title: string;
  artist: string;
  album: string;
  coverUrl: string;
  duration: number;
  source: string;
  nativeStored?: boolean;
  nativeFileId?: string;
  sizeBytes: number;
  cachedAt: string;
}

export interface OfflineCacheStats {
  count: number;
  totalBytes: number;
  formattedSize: string;
  pendingRemovals: number;
}

export interface NativeOfflineStorage {
  isMigrated(): Promise<boolean>;
  finishMigration(pendingRemovals: string[]): Promise<void>;
  begin(key: string, legacy?: boolean): Promise<string | null>;
  download(url: string, requestId: string): Promise<{ id: string; size: number }>;
  append(ticket: string, part: 'audio' | 'cover', bytes: ArrayBuffer): Promise<void>;
  commit(ticket: string, metadata: CachedTrackMeta, fileId?: string): Promise<boolean>;
  cancel(ticket: string, fileId?: string): Promise<void>;
  get(key: string): Promise<{ audio: string; cover: string | null } | null>;
  list(): Promise<CachedTrackMeta[]>;
  keys(): Promise<string[]>;
  stats(): Promise<OfflineCacheStats>;
  remove(key: string): Promise<boolean>;
  clear(): Promise<boolean>;
}
