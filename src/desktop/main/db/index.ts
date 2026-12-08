import { RecordingCatalog } from './recordingCatalog.ts';
import {
  TastePolicyStore,
  tasteTrackAllowedSql,
  tastePlaylistAllowedSql,
  tasteWeightedHistoryScoreSql,
  registerTasteScoring,
} from '../services/tastePolicyStore.ts';
import { isTasteEligible, normalizePlaybackOrigin } from '../../../shared/utils/tastePolicy.ts';
import { getElectronApp } from '../services/electronRuntime.ts';
import {
  readLibraryPage,
  readLibraryStats,
  readLibraryPlaybackTracks,
  readLibraryPlaybackRows,
  readSavedAlbumIds,
  readArtistMembership,
} from './libraryPages.ts';
import type {
  LibraryKind,
  LibraryPage,
  LibraryPageRequest,
  LibraryPlaybackRequest,
} from '../../../shared/types/libraryPage';
import { initializeLibrarySchema } from './schema.ts';
import { loadSqliteRuntime } from './sqliteRuntime.ts';
import {
  applyLibraryBackupRows,
  libraryBackup,
  libraryCommit,
  libraryExec,
  libraryHas,
  libraryHistory,
  libraryQuery,
  libraryRows,
  librarySmartPlaylist,
  libraryStatsSummary,
  libraryTuples,
  type LibraryStatement,
} from './librarySql.ts';
import type { SqlJsStatic } from 'sql.js';
import type { LibraryDatabase, LibraryDriver } from './libraryDatabase.ts';
import fs from 'node:fs';
import path from 'node:path';
import type {
  LikedTrack,
  LyricsLine,
  Playlist,
  PlaylistChanges,
  PlaylistTrack,
  SavedAlbum,
  SearchHistoryItem,
} from '../../../shared/types/index.ts';
import type {
  ListeningStats,
  PlaybackSessionUpdate,
  SmartPlaylistKind,
  SmartPlaylistTrack,
} from '../../../shared/types/index.ts';
import { fixMojibake, decodeHtmlEntities } from '../../../shared/utils/formatters.ts';

function cleanCanonicalUrl(u?: string): string {
  if (!u) return '';
  if (u.includes('127.0.0.1') && u.includes('?url=')) {
    try {
      const parsed = new URL(u);
      return parsed.searchParams.get('url') || u;
    } catch (e) {
      return u;
    }
  }
  return u;
}

export interface DatabasePersistenceStatus {
  state: 'ready' | 'recovered' | 'error';
  message?: string;
}

type LibraryToggle = { statement: LibraryStatement; active: boolean };

export class DatabaseManager {
  public db: LibraryDatabase | null = null;
  public recordings = new RecordingCatalog(
    () => this.db,
    () => this.save(),
  );
  private changeRevision = 0;
  private libraryTasteRevision = 0;
  private libraryTasteChanged?: () => void;
  private tastePolicy = new TastePolicyStore(
    () => this.db,
    () => this.save(true),
  );
  public getTastePolicy() {
    const policy = this.tastePolicy.snapshot();
    const tracks = policy.exclusions.filter((rule) => rule.scope === 'track');
    if (tracks.length) {
      const recordings = new Set<string>();
      this.recordings.withIds(
        tracks.length,
        (index) => tracks[index],
        (_, id) => recordings.add(id),
      );
      policy.excludedRecordings = [...recordings];
    }
    return policy;
  }
  private tastePolicyListeners = new Set<
    (policy: import('../../../shared/types/tastePolicy.ts').TastePolicySnapshot) => void
  >();
  public onTastePolicyChanged(
    listener: (policy: import('../../../shared/types/tastePolicy.ts').TastePolicySnapshot) => void,
  ): () => void {
    this.tastePolicyListeners.add(listener);
    return () => {
      this.tastePolicyListeners.delete(listener);
    };
  }
  private publishTastePolicy(previousRevision: number): void {
    const policy = this.getTastePolicy();
    if (policy.revision === previousRevision) return;
    for (const listener of this.tastePolicyListeners) {
      try {
        listener({
          revision: policy.revision,
          exclusions: policy.exclusions.map((row) => ({ ...row })),
          ...(policy.excludedRecordings
            ? { excludedRecordings: [...policy.excludedRecordings] }
            : {}),
        });
      } catch (error) {
        console.warn('[TastePolicy] Observer failed after committed change:', error);
      }
    }
  }
  public setTasteExcluded(value: unknown) {
    const previousRevision = this.getTastePolicy().revision;
    const policy = this.tastePolicy.set(value);
    if (policy.revision !== previousRevision) this.publishLibraryTasteChange();
    this.publishTastePolicy(previousRevision);
    return this.getTastePolicy();
  }
  public getTasteLikedTracks(likes = this.getLikedTracks()) {
    const policy = this.getTastePolicy();
    return likes.filter((track) => isTasteEligible(track, policy));
  }

  /** In-memory mutation generation; independent of SQLite exports/reopened handles. */
  public getChangeRevision(): number {
    return this.changeRevision;
  }
  public getLibraryTasteRevision(): number {
    return this.libraryTasteRevision;
  }
  public setLibraryTasteChangedHandler(listener: () => void): void {
    this.libraryTasteChanged = listener;
  }
  private publishLibraryTasteChange(): void {
    this.libraryTasteRevision++;
    this.libraryTasteChanged?.();
  }
  private dbFilePath: string;
  private readonly driver?: LibraryDriver;
  private nativeBackup?: () => void;
  public statementsFreedCount: number = 0;
  private saveDebounceTimer: NodeJS.Timeout | null = null;
  private lastPersistedSnapshot: Buffer | null = null;
  private lastBackupAt = 0;
  private recoveredFromBackup = false;
  private persistenceStatus: DatabasePersistenceStatus = { state: 'ready' };
  private persistenceStatusHandler: ((status: DatabasePersistenceStatus) => void) | null = null;
  private persistenceErrorHandler: ((error: Error) => void) | null = null;

  public setPersistenceErrorHandler(handler: ((error: Error) => void) | null): void {
    this.persistenceErrorHandler = handler;
  }

  public setPersistenceStatusHandler(
    handler: ((status: DatabasePersistenceStatus) => void) | null,
  ): void {
    this.persistenceStatusHandler = handler;
  }

  private publishPersistenceStatus(status: DatabasePersistenceStatus): void {
    const changed =
      status.state !== this.persistenceStatus.state ||
      status.message !== this.persistenceStatus.message;
    this.persistenceStatus = status;
    if (changed) {
      try {
        this.persistenceStatusHandler?.({ ...status });
      } catch {
        /* UI observers cannot prevent saving. */
      }
    }
  }

  public getPersistenceStatus(): DatabasePersistenceStatus {
    return { ...this.persistenceStatus };
  }

  private persistenceFailure(message: string, cause: unknown): Error {
    const error = Object.assign(new Error(message), { name: 'SoSoDatabaseError', cause });
    this.publishPersistenceStatus({ state: 'error', message });
    console.error('[SQLite] ' + message, cause);
    try {
      this.persistenceErrorHandler?.(error);
    } catch {
      /* Reporting cannot prevent recovery. */
    }
    return error;
  }

  private openSnapshot(SQL: SqlJsStatic, bytes: Buffer): LibraryDatabase {
    if (bytes.length < 100 || bytes.subarray(0, 16).toString('binary') !== 'SQLite format 3\0') {
      throw new Error('Invalid SQLite header or truncated database');
    }
    const candidate = new SQL.Database(bytes);
    try {
      const check = candidate.exec('PRAGMA quick_check;');
      if (check.length !== 1 || check[0].values.length !== 1 || check[0].values[0][0] !== 'ok') {
        throw new Error('SQLite integrity check failed');
      }
      return candidate;
    } catch (error) {
      candidate.close();
      throw error;
    }
  }

  private flushFileSync(filePath: string): void {
    const descriptor = fs.openSync(filePath, 'r+');
    try {
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  }

  private flushDirectorySync(): void {
    // Windows does not permit opening directory descriptors through node:fs.
    if (process.platform === 'win32') return;
    const descriptor = fs.openSync(path.dirname(this.dbFilePath), 'r');
    try {
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  }

  private async writeDurableSnapshot(filePath: string, bytes: Buffer): Promise<void> {
    await fs.promises.writeFile(filePath, bytes, { flag: 'wx', mode: 0o600 });
    const handle = await fs.promises.open(filePath, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private writeDurableSnapshotSync(filePath: string, bytes: Buffer): void {
    const descriptor = fs.openSync(filePath, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  }

  private savedSnapshot(bytes?: Buffer, backedUp = false): void {
    if (bytes) this.lastPersistedSnapshot = bytes;
    if (backedUp) this.lastBackupAt = Date.now();
    this.publishPersistenceStatus(
      this.recoveredFromBackup
        ? {
            state: 'recovered',
            message:
              'Медиатека восстановлена из резервной копии. Повреждённый файл сохранён отдельно.',
          }
        : { state: 'ready' },
    );
  }

  constructor(customDbPath?: string, driver?: LibraryDriver) {
    this.driver = driver;
    if (customDbPath) {
      this.dbFilePath = customDbPath;
    } else {
      let userDataPath = '';
      try {
        const app = getElectronApp();
        if (app && typeof app.getPath === 'function') {
          userDataPath = app.getPath('userData');
        }
      } catch (e) {}
      if (!userDataPath) {
        userDataPath = process.cwd();
      }
      if (!fs.existsSync(userDataPath)) {
        fs.mkdirSync(userDataPath, { recursive: true });
      }
      this.dbFilePath = path.join(userDataPath, 'soso_music.sqlite');
    }
  }

  public getDb(): LibraryDatabase | null {
    return this.db;
  }

  public get dbInstance(): LibraryDatabase | null {
    return this.db;
  }

  public prepare(sql: string) {
    if (!this.db) throw new Error('Database not initialized');
    return this.db.prepare(sql);
  }

  public async init(): Promise<void> {
    try {
      if (this.driver) {
        const { database, recovered, backup } = this.driver.open(this.dbFilePath);
        this.db = database;
        this.recoveredFromBackup = recovered;
        this.nativeBackup = backup;
      } else {
        let appPath = process.cwd();
        try {
          appPath = getElectronApp()?.getAppPath?.() || appPath;
        } catch {}
        const SQL = await loadSqliteRuntime(appPath);
        this.openLibrary(SQL);
      }
      this.observeStatements();
      if (!this.driver) this.initSchema();
      await this.saveAsync();
    } catch (error) {
      if (this.saveDebounceTimer) clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
      try {
        this.db?.close();
      } catch {
        /* Preserve the original initialization failure. */
      }
      this.db = null;
      this.nativeBackup = undefined;
      if (error instanceof Error && error.name === 'SoSoDatabaseError') throw error;
      throw this.persistenceFailure(
        'Не удалось открыть медиатеку. Исходные файлы сохранены; пустая база не создана. Восстановите резервную копию или проверьте диск.',
        error,
      );
    }
  }

  private openLibrary(SQL: SqlJsStatic): void {
    const primaryExists = this.dbFilePath !== ':memory:' && fs.existsSync(this.dbFilePath);
    const backupPath = this.dbFilePath + '.bak';
    const backupExists = this.dbFilePath !== ':memory:' && fs.existsSync(backupPath);
    if (!primaryExists && !backupExists) {
      this.db = new SQL.Database();
      return;
    }
    let primaryError: unknown;
    if (primaryExists) {
      try {
        const bytes = fs.readFileSync(this.dbFilePath);
        this.db = this.openSnapshot(SQL, bytes);
        this.lastPersistedSnapshot = bytes;
      } catch (error) {
        primaryError = error;
      }
    }
    if (this.db) return;
    if (!backupExists) throw primaryError || new Error('Database is missing');
    const bytes = fs.readFileSync(backupPath),
      recovered = this.openSnapshot(SQL, bytes);
    try {
      if (primaryExists) this.preserveCorruptDatabase();
    } catch (error) {
      recovered.close();
      throw error;
    }
    this.db = recovered;
    this.lastPersistedSnapshot = bytes;
    this.recoveredFromBackup = true;
  }

  private preserveCorruptDatabase(): void {
    const preserved = this.dbFilePath + '.corrupt.' + Date.now() + '.' + process.pid;
    fs.copyFileSync(this.dbFilePath, preserved, fs.constants.COPYFILE_EXCL);
    this.flushFileSync(preserved);
  }

  private observeStatements(): void {
    const prepare = this.db!.prepare.bind(this.db);
    this.db!.prepare = (...args: Parameters<LibraryDatabase['prepare']>) => {
      const statement = prepare(...args),
        free = statement.free.bind(statement);
      statement.free = () => {
        this.statementsFreedCount++;
        return free();
      };
      return statement;
    };
  }

  private activeSave: { revision: number; promise: Promise<void> } | null = null;
  private persistenceGeneration = 0;
  private persistedRevision = -1;

  public save(immediate = false): void {
    this.changeRevision++;
    if (!this.db || this.dbFilePath === ':memory:') return;

    if (!immediate) {
      if (this.saveDebounceTimer) return;
      this.saveDebounceTimer = setTimeout(() => {
        this.saveDebounceTimer = null;
        this.persistAsync().catch(() => {});
      }, 500);
      return;
    }

    if (this.saveDebounceTimer) {
      clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
    }
    this.persistAsync().catch(() => {});
  }

  private exportSnapshot(): Buffer {
    const bytes = this.db?.export?.();
    if (!bytes) throw new Error('SQLite snapshot export unavailable');
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  public async saveAsync(): Promise<void> {
    // Explicit callers may have written through the raw SQLite handle.
    this.changeRevision++;
    await this.persistAsync();
  }

  public async flushPending(): Promise<void> {
    if (this.saveDebounceTimer) clearTimeout(this.saveDebounceTimer);
    this.saveDebounceTimer = null;
    await this.persistAsync();
  }

  private async persistAsync(): Promise<void> {
    if (!this.db || this.dbFilePath === ':memory:') return;
    const target = this.changeRevision;
    while (this.persistedRevision < target) {
      if (!this.activeSave) {
        const revision = this.changeRevision;
        const promise = this.writeSnapshot(revision).finally(() => {
          this.activeSave = null;
        });
        this.activeSave = { revision, promise };
      }
      const { revision, promise } = this.activeSave;
      try {
        await promise;
      } catch (error) {
        if (revision >= target && this.persistedRevision < target) throw error;
      }
    }
  }

  private async writeSnapshot(revision: number): Promise<void> {
    if (this.nativeBackup) {
      try {
        this.nativeBackup();
        this.persistedRevision = revision;
        this.savedSnapshot();
      } catch (error) {
        throw this.persistenceFailure(
          'Не удалось сохранить медиатеку. Изменения могут не сохраниться. Проверьте свободное место и доступ к диску.',
          error,
        );
      }
      return;
    }
    const generation = ++this.persistenceGeneration;
    const tempPath = this.dbFilePath + '.tmp.' + process.pid + '.' + Date.now() + '.' + generation;
    const backupTempPath = tempPath + '.backup';
    try {
      const buffer = this.exportSnapshot();
      const backUp = this.lastBackupAt === 0 || Date.now() - this.lastBackupAt >= 60000;
      await this.writeDurableSnapshot(tempPath, buffer);
      if (backUp)
        await this.writeDurableSnapshot(backupTempPath, this.lastPersistedSnapshot || buffer);
      // Guard and renames run in one turn so an old write cannot win after quit-save.
      if (generation === this.persistenceGeneration) {
        if (backUp) fs.renameSync(backupTempPath, this.dbFilePath + '.bak');
        fs.renameSync(tempPath, this.dbFilePath);
        this.flushDirectorySync();
        this.persistedRevision = revision;
        this.savedSnapshot(buffer, backUp);
      }
    } catch (error) {
      if (generation !== this.persistenceGeneration) return;
      throw this.persistenceFailure(
        'Не удалось сохранить медиатеку. Изменения могут не сохраниться. Проверьте свободное место и доступ к диску.',
        error,
      );
    } finally {
      for (const pending of [tempPath, backupTempPath]) {
        try {
          await fs.promises.unlink(pending);
        } catch {
          /* Already renamed, or not created. */
        }
      }
    }
  }

  public saveSync(pendingOnly = false): void {
    if (!pendingOnly) this.changeRevision++;
    if (!this.db || this.dbFilePath === ':memory:') return;
    if (this.saveDebounceTimer) clearTimeout(this.saveDebounceTimer);
    this.saveDebounceTimer = null;
    if (this.persistedRevision === this.changeRevision) return;
    if (this.nativeBackup) {
      this.nativeBackup();
      this.persistedRevision = this.changeRevision;
      this.savedSnapshot();
      return;
    }
    const generation = ++this.persistenceGeneration;
    const tempPath = this.dbFilePath + '.tmp.' + process.pid + '.' + Date.now() + '.' + generation;
    const backupTempPath = tempPath + '.backup';
    try {
      const buffer = this.exportSnapshot();
      const backUp = this.lastBackupAt === 0 || Date.now() - this.lastBackupAt >= 60000;
      this.writeDurableSnapshotSync(tempPath, buffer);
      if (backUp)
        this.writeDurableSnapshotSync(backupTempPath, this.lastPersistedSnapshot || buffer);
      if (backUp) fs.renameSync(backupTempPath, this.dbFilePath + '.bak');
      fs.renameSync(tempPath, this.dbFilePath);
      this.flushDirectorySync();
      this.persistedRevision = this.changeRevision;
      this.savedSnapshot(buffer, backUp);
    } catch (error) {
      throw this.persistenceFailure(
        'Не удалось сохранить медиатеку перед выходом. Изменения могут не сохраниться. Проверьте диск и повторите сохранение.',
        error,
      );
    } finally {
      for (const pending of [tempPath, backupTempPath]) {
        try {
          fs.unlinkSync(pending);
        } catch {
          /* Already renamed, or not created. */
        }
      }
    }
  }

  private initSchema(): void {
    if (this.db) initializeLibrarySchema(this.db);
  }

  private withRecordingIds<T extends object>(rows: T[], readId: (row: T) => string): T[] {
    this.recordings.withIds(
      rows.length,
      (index) => ({ ...rows[index], id: readId(rows[index]) }),
      (index, canonical, fallback) => {
        const row = rows[index];
        if (canonical !== ((row as { recordingId?: string }).recordingId || fallback))
          rows[index] = { ...row, recordingId: canonical };
      },
    );
    return rows;
  }

  public getLibraryPage<K extends LibraryKind>(request: LibraryPageRequest<K>): LibraryPage<K> {
    const page = readLibraryPage(this.db, request, (value) =>
      fixMojibake(decodeHtmlEntities(value)),
    );
    if (request.kind === 'tracks')
      page.items = this.withRecordingIds(page.items, (row) =>
        String((row as LikedTrack).deezer_id),
      );
    return page;
  }
  public getLibraryStats() {
    return readLibraryStats(this.db);
  }
  public getLibraryPlaybackTracks(request: LibraryPlaybackRequest) {
    return this.withRecordingIds(
      readLibraryPlaybackTracks(this.db, request, (value) =>
        fixMojibake(decodeHtmlEntities(value)),
      ),
      (row) => row.deezer_id,
    );
  }
  public getLibraryPlaybackRows(request: LibraryPlaybackRequest) {
    const rows = readLibraryPlaybackRows(this.db, request);
    this.recordings.withIds(
      rows.length,
      (index) => ({ id: rows[index][0], preview_url: rows[index][6], cover_url: rows[index][5] }),
      (index, approved, fallback) => {
        if (approved !== fallback) rows[index][8] = approved;
      },
    );
    return rows;
  }
  public getSavedAlbumIds() {
    return readSavedAlbumIds(this.db);
  }
  public getArtistMembership() {
    return readArtistMembership(this.db);
  }

  // ================= LIKED TRACKS =================

  public getLikedTrackIds(): string[] {
    if (!this.db) return [];
    return libraryTuples<[string]>(this.db, libraryQuery('liked_ids')).map(([id]) => String(id));
  }

  public getLikedTracks(): LikedTrack[] {
    if (!this.db) return [];
    return this.withRecordingIds(
      libraryRows<LikedTrack>(this.db, libraryQuery('liked_tracks')),
      (row) => row.deezer_id,
    );
  }

  public isTrackLiked(deezerId: string | number): boolean {
    if (!this.db) return false;
    return libraryHas(
      this.db,
      libraryQuery('has_like', { aliases: this.recordings.aliases(String(deezerId)) }),
    );
  }

  public toggleLikeTrack(track: {
    deezer_id: string | number;
    title: string;
    artist: string;
    album?: string;
    album_id?: string | number;
    cover_url?: string;
    preview_url?: string;
    duration?: number;
    source?: 'youtube' | 'soundcloud' | 'deezer';
  }): { liked: boolean } {
    if (!this.db) return { liked: false };
    const id = String(track.deezer_id);
    this.recordings.register({
      id,
      source: track.source,
      title: track.title,
      artist: { name: track.artist },
      album: { title: track.album || '', cover: track.cover_url },
      duration: track.duration || 0,
      preview: track.preview_url || '',
    });
    const aliases = this.recordings.aliases(id);
    const lookupAliases = [...new Set(aliases.flatMap((alias) => this.recordings.aliases(alias)))];
    const exists = libraryHas(this.db, libraryQuery('has_like', { aliases: lookupAliases }));
    const plan = libraryQuery<LibraryToggle>('toggle_like', {
      id,
      aliases,
      exists,
      data: {
        ...track,
        album_id: track.album_id ? String(track.album_id) : '',
        cover_url: cleanCanonicalUrl(track.cover_url),
        preview_url: cleanCanonicalUrl(track.preview_url),
        duration: Number(track.duration),
      },
    });
    libraryExec(this.db, plan.statement);
    this.save();
    this.publishLibraryTasteChange();
    return { liked: plan.active };
  }

  // ================= SAVED ALBUMS =================

  public getSavedAlbums(): SavedAlbum[] {
    return this.db ? libraryRows<SavedAlbum>(this.db, libraryQuery('saved_albums')) : [];
  }

  public isAlbumSaved(albumId: string | number): boolean {
    return this.db
      ? libraryHas(this.db, libraryQuery('has_album', { id: String(albumId) }))
      : false;
  }

  public toggleSaveAlbum(album: {
    id: string | number;
    title: string;
    artist_name?: string;
    artist?: { id?: string | number; name: string } | string;
    cover_url?: string;
    cover?: string;
    cover_medium?: string;
    cover_big?: string;
    cover_xl?: string;
    release_date?: string;
    record_type?: string;
    track_count?: number;
  }): { saved: boolean } {
    if (!this.db) return { saved: false };
    const id = String(album.id);
    const plan = libraryQuery<LibraryToggle>('toggle_album', {
      id,
      exists: this.isAlbumSaved(id),
      data: {
        ...album,
        artist_id: typeof album.artist === 'object' ? String(album.artist?.id || '') : '',
        cover_url: cleanCanonicalUrl(album.cover_url),
        cover_xl: cleanCanonicalUrl(album.cover_xl),
        cover_big: cleanCanonicalUrl(album.cover_big),
        cover_medium: cleanCanonicalUrl(album.cover_medium),
        cover: cleanCanonicalUrl(album.cover),
        track_count: Number(album.track_count),
      },
    });
    libraryExec(this.db, plan.statement);
    this.save();
    return { saved: plan.active };
  }

  // ================= FOLLOWED ARTISTS =================

  public getFollowedArtists(): any[] {
    if (!this.db) return [];
    try {
      return libraryRows<Record<string, unknown>>(this.db, libraryQuery('followed_artists')).map(
        (row) => ({
          id: String(row.id),
          name: String(row.name),
          picture_url: String(row.picture_url || ''),
          followed_at: String(row.followed_at),
        }),
      );
    } catch (error) {
      console.error('Error fetching followed artists:', error);
      return [];
    }
  }

  public isArtistFollowed(artistId: string | number): boolean {
    if (!this.db || !artistId) return false;
    try {
      return libraryHas(this.db, libraryQuery('has_artist', { id: String(artistId) }));
    } catch {
      return false;
    }
  }

  public toggleFollowArtist(artist: { id: string | number; name: string; picture_url?: string }): {
    followed: boolean;
  } {
    if (!this.db || !artist.id) return { followed: false };
    const id = String(artist.id);
    const plan = libraryQuery<LibraryToggle>('toggle_artist', {
      id,
      exists: this.isArtistFollowed(id),
      data: { name: artist.name, picture_url: cleanCanonicalUrl(artist.picture_url) },
    });
    libraryExec(this.db, plan.statement);
    this.save();
    return { followed: plan.active };
  }

  // ================= PLAYLISTS =================

  public getPlaylists(playlistId?: string): Playlist[] {
    if (!this.db) return [];
    return libraryRows<Playlist>(this.db, libraryQuery('playlists', { id: playlistId })).map(
      (row) => ({
        ...row,
        name: fixMojibake(decodeHtmlEntities(row.name || '')),
        description: fixMojibake(decodeHtmlEntities(row.description || '')),
      }),
    );
  }

  public createPlaylist(name: string, description: string = ''): Playlist {
    if (!this.db) throw new Error('Database not initialized');
    const id = 'pl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const { statement, playlist } = libraryQuery<{
      statement: LibraryStatement;
      playlist: Playlist;
    }>('create_playlist', {
      id,
      data: {
        name: fixMojibake(decodeHtmlEntities(String(name || '').trim())),
        description: fixMojibake(decodeHtmlEntities(String(description || '').trim())),
        created_at: new Date().toISOString(),
      },
    });
    libraryExec(this.db, statement);
    this.save();
    return playlist;
  }

  public updatePlaylist(playlistId: string, changes: PlaylistChanges): Playlist | null {
    if (!this.db) return null;
    const statement = libraryQuery<LibraryStatement | null>('update_playlist', {
      id: playlistId,
      data: {
        ...changes,
        canonical_name:
          changes.name == null ? undefined : fixMojibake(decodeHtmlEntities(changes.name.trim())),
      },
    });
    if (!statement) return null;
    libraryExec(this.db, statement);
    if (!this.db.getRowsModified()) return null;
    this.save();
    return this.getPlaylists(playlistId)[0] ?? null;
  }

  public setPlaylistCover(playlistId: string, coverUrl: string): boolean {
    if (!this.db) return false;
    libraryExec(
      this.db,
      libraryQuery('playlist_cover', { id: playlistId, data: { cover_url: coverUrl } }),
    );
    const changed = this.db.getRowsModified() > 0;
    if (changed) this.save();
    return changed;
  }

  public deletePlaylist(playlistId: string): boolean {
    if (!this.db) return false;
    try {
      const statements = libraryQuery<LibraryStatement[]>('delete_playlist', { id: playlistId });
      libraryCommit(this.db, statements);
      this.save();
      this.publishLibraryTasteChange();
      return true;
    } catch (error) {
      console.error('Failed to delete playlist transactionally:', error);
      return false;
    }
  }

  public getTrackPlaylistIds(trackId: string | number): string[] {
    if (!this.db) return [];
    return libraryTuples<[string]>(
      this.db,
      libraryQuery('track_playlist_ids', { id: String(trackId) }),
    ).map(([id]) => String(id));
  }

  public getPlaylistTracks(playlistId: string): PlaylistTrack[] {
    if (!this.db) return [];
    const tracks = libraryRows<PlaylistTrack>(
      this.db,
      libraryQuery('playlist_tracks', { id: playlistId }),
    );
    for (const track of tracks) {
      track.title = fixMojibake(decodeHtmlEntities(track.title || ''));
      track.artist = fixMojibake(decodeHtmlEntities(track.artist || ''));
    }
    return this.withRecordingIds(tracks, (row) => row.track_deezer_id);
  }

  public getPlaylistRecommendationTracks(): Pick<
    PlaylistTrack,
    'track_deezer_id' | 'title' | 'artist' | 'duration'
  >[] {
    if (!this.db) return [];
    const tracks = libraryRows<Record<string, unknown>>(
      this.db,
      libraryQuery('playlist_recommendations'),
    ).map((row) => ({
      track_deezer_id: String(row.track_deezer_id),
      title: fixMojibake(decodeHtmlEntities(String(row.title ?? ''))),
      artist: fixMojibake(decodeHtmlEntities(String(row.artist ?? ''))),
      duration: Number(row.duration) || 0,
    }));
    return this.withRecordingIds(tracks, (track) => track.track_deezer_id);
  }

  public addTrackToPlaylist(
    playlistId: string,
    track: {
      deezer_id: string | number;
      title: string;
      artist: string;
      album?: string;
      cover_url?: string;
      preview_url?: string;
      duration?: number;
    },
  ): boolean {
    if (!this.db) return false;
    libraryExec(
      this.db,
      libraryQuery('playlist_add_track', {
        id: playlistId,
        data: {
          ...track,
          track_id: String(track.deezer_id),
          cover_url: cleanCanonicalUrl(track.cover_url),
          preview_url: cleanCanonicalUrl(track.preview_url),
          duration: Number(track.duration),
        },
      }),
    );
    this.save();
    this.publishLibraryTasteChange();
    return true;
  }

  public removeTrackFromPlaylist(playlistId: string, trackDeezerId: string | number): boolean {
    if (!this.db) return false;
    libraryExec(
      this.db,
      libraryQuery('playlist_remove_track', {
        id: playlistId,
        data: { track_id: String(trackDeezerId) },
      }),
    );
    this.save();
    this.publishLibraryTasteChange();
    return true;
  }

  // ================= SEARCH HISTORY =================

  public getSearchHistory(limit: number = 10): SearchHistoryItem[] {
    return this.db
      ? libraryRows<SearchHistoryItem>(this.db, libraryQuery('search_history', { data: { limit } }))
      : [];
  }

  public addSearchHistory(query: string): void {
    if (!this.db) return;
    const statement = libraryQuery<LibraryStatement | null>('search_add', { data: { query } });
    if (!statement) return;
    libraryExec(this.db, statement);
    try {
      libraryExec(this.db, libraryQuery('search_prune'));
    } catch (error) {
      console.warn('[SQLite] Failed to prune old search history:', error);
    }
    this.save();
  }

  public clearSearchHistory(): void {
    if (!this.db) return;
    libraryExec(this.db, libraryQuery('search_clear'));
    this.save();
  }

  public removeSearchHistoryItem(id: number): void {
    if (!this.db) return;
    libraryExec(this.db, libraryQuery('search_remove', { id }));
    this.save();
  }

  // ================= BACKUP & RESTORE =================

  public exportData(): {
    success: boolean;
    error?: string;
    message?: string;
    payload?: any;
    stats?: {
      tracks: number;
      albums: number;
      artists?: number;
      playlists: number;
      playlistTracks: number;
    };
  } {
    if (!this.db) {
      return {
        success: false,
        error: 'DB_NOT_INITIALIZED',
        message: 'База данных не инициализирована.',
      };
    }

    const likedTracks = this.getLikedTracks();
    const savedAlbums = this.getSavedAlbums();
    const followedArtists = this.getFollowedArtists();
    const playlists = this.getPlaylists();

    const allPlaylistTracks: PlaylistTrack[] = [];
    for (const pl of playlists) {
      const tracks = this.getPlaylistTracks(pl.id);
      allPlaylistTracks.push(...tracks);
    }
    const searchHistory = this.getSearchHistory(100);

    const metadata = libraryBackup<ReturnType<DatabaseManager['exportData']>>('export', {
      timestamp: new Date().toISOString(),
      counts: {
        tracks: likedTracks.length,
        albums: savedAlbums.length,
        artists: followedArtists.length,
        playlists: playlists.length,
        playlistTracks: allPlaylistTracks.length,
      },
    });
    if (metadata.success) {
      metadata.payload.data = {
        liked_tracks: likedTracks,
        saved_albums: savedAlbums,
        followed_artists: followedArtists,
        playlists,
        playlist_tracks: allPlaylistTracks,
        search_history: searchHistory,
        taste_exclusions: this.getTastePolicy().exclusions,
        recording_aliases: this.recordings.exportAliases(),
      };
    }
    return metadata;
  }

  public importData(raw: string | object): {
    success: boolean;
    error?: string;
    message?: string;
    stats?: {
      tracks: number;
      albums: number;
      artists?: number;
      playlists: number;
      playlistTracks: number;
    };
  } {
    if (!this.db) {
      return {
        success: false,
        error: 'DB_NOT_INITIALIZED',
        message: 'База данных не инициализирована.',
      };
    }

    let parsed: any;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch (e: any) {
        return {
          success: false,
          error: 'INVALID_JSON',
          message: 'Файл повреждён или не является корректным JSON.',
        };
      }
    } else {
      parsed = raw;
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        success: false,
        error: 'INVALID_FORMAT',
        message: 'Некорректная структура файла резервной копии.',
      };
    }

    type Stats = NonNullable<ReturnType<DatabaseManager['importData']>['stats']>;
    const root = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
    const layout = libraryBackup<{
      groups: [keyof Stats, string[]][];
      auxiliary: { history: string; policy: string; aliases: string };
    }>('layout');
    const readRows = (keys: string[]): unknown[] =>
      [root, parsed].flatMap((record) => keys.map((key) => record[key])).find(Array.isArray) ?? [];
    const sections = layout.groups.map(([name, keys]) => ({ name, rows: readRows(keys) }));
    if (sections.every(({ rows }) => !rows.length)) {
      return {
        success: false,
        error: 'EMPTY_BACKUP',
        message: 'В выбранном файле нет данных для восстановления.',
      };
    }

    const previousTasteRevision = this.getTastePolicy().revision;
    const timestamp = new Date().toISOString();
    const policy = root[layout.auxiliary.policy];
    const stats: Stats = { tracks: 0, albums: 0, artists: 0, playlists: 0, playlistTracks: 0 };
    try {
      this.db.run('BEGIN TRANSACTION;');
      if (Array.isArray(policy)) {
        const plan = libraryBackup<{
          error?: string;
          before: LibraryStatement;
          after: LibraryStatement;
        }>('replace_policy', { count: policy.length });
        if (plan.error) throw new Error(plan.error);
        libraryExec(this.db, plan.before);
        applyLibraryBackupRows(this.db, 'policy', policy, timestamp, cleanCanonicalUrl);
        libraryExec(this.db, plan.after);
      }
      for (const { name, rows } of sections) {
        stats[name] = applyLibraryBackupRows(this.db, name, rows, timestamp, cleanCanonicalUrl);
      }
      this.recordings.importAliases(root[layout.auxiliary.aliases]);
      applyLibraryBackupRows(
        this.db,
        'history',
        readRows([layout.auxiliary.history]),
        timestamp,
        cleanCanonicalUrl,
      );
      this.db.run('COMMIT;');
      this.save();
      this.publishLibraryTasteChange();
      this.publishTastePolicy(previousTasteRevision);
      return { success: true, stats };
    } catch (err: any) {
      try {
        this.db.run('ROLLBACK;');
      } catch (r) {
        console.warn('[SQLite] Rollback failed:', r);
      }
      console.error('Error during database import transaction:', err);
      return {
        success: false,
        error: 'IMPORT_FAILED',
        message: err?.message || 'Ошибка записи в базу данных.',
      };
    }
  }

  // ================= SCROBBLES & DISLIKES =================

  public recordScrobble(data: {
    track: {
      id?: string | number;
      deezer_id?: string | number;
      title: string;
      artist?: string | { name: string };
    };
    completed?: boolean;
    skipped?: boolean;
    repeated?: boolean;
  }): void {
    if (!this.db || !data?.track) return;
    const statement = libraryHistory<LibraryStatement | null>('scrobble', {
      id: String(data.track.id || data.track.deezer_id || ''),
      data,
    });
    if (!statement) return;
    libraryExec(this.db, statement);
    this.save(false);
  }

  public recordPlaybackSession(data: PlaybackSessionUpdate): void {
    if (!this.db || !data?.track) return;
    const input = {
      id: data.sessionId,
      data: {
        track_id: String(data.track.id || ''),
        track: { title: data.track.title, artist: data.track.artist },
        seconds: Number(data.playedSeconds),
        completed: !!data.completed,
        skipped: !!data.skipped,
        repeated: !!data.repeated,
        origin: normalizePlaybackOrigin(data.origin),
      },
    };
    const lookup = libraryHistory<LibraryStatement | null>('session_lookup', input);
    if (!lookup) return;
    const [previous] = libraryRows<Record<string, unknown>>(this.db, lookup);
    const plan = libraryHistory<LibraryStatement[] | null>('session_checkpoint', {
      ...input,
      previous,
    });
    if (!plan) return;
    libraryCommit(this.db, plan);
    this.save(false);
  }

  public dislikeTrack(track: {
    id?: string | number;
    deezer_id?: string | number;
    title: string;
    artist?: string | { name: string };
  }): boolean {
    if (!this.db || !track) return false;
    const plan = libraryHistory<LibraryStatement[] | null>('dislike', {
      id: String(track.id || track.deezer_id || ''),
      data: track,
    });
    if (!plan) return false;
    libraryCommit(this.db, plan);
    this.save(true);
    this.publishLibraryTasteChange();
    return true;
  }

  public undislikeTrack(trackId: string | number): boolean {
    if (!this.db || !trackId) return false;
    libraryExec(this.db, libraryHistory('undislike', { id: String(trackId) }));
    this.save(true);
    this.publishLibraryTasteChange();
    return true;
  }

  public getDislikedTrackIds(): string[] {
    if (!this.db) return [];
    return libraryTuples<[string]>(this.db, libraryHistory('disliked')).map(([id]) => String(id));
  }

  public getDislikedWaveTracks(): {
    id: string;
    title: string;
    artist: string;
    recordingId?: string;
  }[] {
    if (!this.db) return [];
    const tracks = libraryRows<Record<string, unknown>>(this.db, libraryHistory('disliked')).map(
      (row) => ({
        id: String(row.track_id),
        title: String(row.title || ''),
        artist: String(row.artist || ''),
      }),
    );
    return this.withRecordingIds(tracks, (track) => track.id);
  }

  public isTrackDisliked(trackId: string | number): boolean {
    return (
      !!this.db &&
      !!trackId &&
      libraryHas(this.db, libraryHistory('has_dislike', { id: String(trackId) }))
    );
  }

  public getScrobbledTopArtists(limit = 20): { name: string; score: number }[] {
    if (!this.db) return [];
    registerTasteScoring(this.db);
    const stmt = this.db.prepare(`
      SELECT s.artist, SUM(${tasteWeightedHistoryScoreSql('s')}) AS score
      FROM track_scrobbles s
      WHERE ${tasteTrackAllowedSql('s.track_id')}
      GROUP BY LOWER(s.artist)
      HAVING score > 0
      ORDER BY score DESC
      LIMIT ?
    `);
    const results: { name: string; score: number }[] = [];
    try {
      stmt.bind([limit]);
      while (stmt.step()) {
        const row = stmt.getAsObject();
        if (row.artist) {
          results.push({ name: String(row.artist), score: Number(row.score) });
        }
      }
    } finally {
      stmt.free();
    }
    return results;
  }

  public getWaveTasteTracks(
    limit = 30,
  ): { id: string; title: string; artist: string; duration: number }[] {
    if (!this.db) return [];
    registerTasteScoring(this.db);
    const stmt = this.db.prepare(`
      SELECT s.track_id AS id, s.title, s.artist, COALESCE(l.duration, 180) AS duration,
             ${tasteWeightedHistoryScoreSql('s')} AS score
      FROM track_scrobbles s
      LEFT JOIN liked_tracks l ON l.deezer_id = s.track_id
      WHERE ${tasteWeightedHistoryScoreSql('s')} > 0 AND ${tasteTrackAllowedSql('s.track_id')}
      ORDER BY score DESC
      LIMIT ?
    `);
    const results: { id: string; title: string; artist: string; duration: number }[] = [];
    try {
      stmt.bind([limit]);
      while (stmt.step()) {
        const row = stmt.getAsObject();
        if (row.id && row.title && row.artist) {
          results.push({
            id: String(row.id),
            title: String(row.title),
            artist: String(row.artist),
            duration: Number(row.duration) || 180,
          });
        }
      }
    } finally {
      stmt.free();
    }
    return results;
  }

  /** One bounded query: no artwork/audio URLs, one candidate per artist in each playlist. */
  public getPlaylistWaveTracks(): {
    playlist_id: string;
    track_deezer_id: string;
    title: string;
    artist: string;
    duration: number;
  }[] {
    if (!this.db) return [];
    const stmt = this.db.prepare(
      'WITH artist_rows AS (SELECT playlist_id, track_deezer_id, title, artist, duration, added_at, ' +
        'ROW_NUMBER() OVER (PARTITION BY playlist_id, LOWER(TRIM(artist)) ORDER BY added_at DESC, position DESC) AS artist_rank ' +
        'FROM playlist_tracks WHERE NOT EXISTS (SELECT 1 FROM disliked_tracks d WHERE d.track_id = track_deezer_id) AND ' +
        tasteTrackAllowedSql('track_deezer_id') +
        ' AND ' +
        tastePlaylistAllowedSql('playlist_id') +
        '), ' +
        'playlist_rows AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY playlist_id ORDER BY added_at DESC, track_deezer_id) AS playlist_rank ' +
        'FROM artist_rows WHERE artist_rank = 1) ' +
        'SELECT playlist_id, track_deezer_id, title, artist, duration FROM playlist_rows WHERE playlist_rank <= 8 ' +
        'ORDER BY playlist_rank, playlist_id LIMIT 64',
    );
    const rows: any[] = [];
    try {
      while (stmt.step()) rows.push(stmt.getAsObject());
    } finally {
      stmt.free();
    }
    return rows;
  }

  // ================= LISTENING HISTORY =================

  public addListeningHistory(track: {
    track_id: string | number;
    title: string;
    artist: string;
    album?: string;
    cover_url?: string;
    source?: string;
    duration?: number;
  }): void {
    if (!this.db || !track || !track.title) return;
    const trackId = String(track.track_id || '');
    if (!trackId) return;
    this.recordings.register({
      id: trackId,
      source: ['youtube', 'soundcloud', 'deezer'].includes(track.source || '')
        ? (track.source as 'youtube' | 'soundcloud' | 'deezer')
        : undefined,
      title: track.title,
      artist: { name: track.artist },
      album: { title: track.album || '' },
      duration: track.duration || 0,
      preview: '',
    });

    libraryCommit(
      this.db,
      libraryHistory<LibraryStatement[]>('history_append', {
        id: trackId,
        data: { ...track, cover_url: cleanCanonicalUrl(track.cover_url) },
      }),
    );
    this.save(true);
  }

  public getListeningHistory(limit = 50, uniqueTracks = false): any[] {
    if (!this.db) return [];
    const rows = libraryRows<Record<string, unknown>>(
      this.db,
      libraryHistory('history_read', {
        data: { limit, unique: uniqueTracks },
      }),
    );
    return this.withRecordingIds(rows, (row) => String(row.track_id));
  }

  public clearListeningHistory(): void {
    if (!this.db) return;
    libraryExec(this.db, libraryHistory('history_clear'));
    this.save(true);
  }

  // ================= LYRICS CACHE =================

  public getCachedLyrics(cacheKey: string): { synced: boolean; lines: LyricsLine[] } | null {
    if (!this.db || !cacheKey) return null;
    try {
      const stmt = this.db.prepare(
        'SELECT lyrics_json, synced FROM lyrics_cache WHERE cache_key = ?',
      );
      try {
        stmt.bind([cacheKey]);
        if (stmt.step()) {
          const row = stmt.getAsObject();
          const lines = JSON.parse(String(row.lyrics_json));
          if (Array.isArray(lines) && lines.length > 0) {
            return { synced: Number(row.synced) === 1, lines };
          }
        }
      } finally {
        stmt.free();
      }
    } catch (e) {
      console.error('[DB] Error reading lyrics cache:', e);
    }
    return null;
  }

  public saveLyricsCache(cacheKey: string, lines: LyricsLine[], synced: boolean): void {
    if (!this.db || !cacheKey || !lines || lines.length === 0) return;
    try {
      this.db.run(
        `INSERT OR REPLACE INTO lyrics_cache (cache_key, lyrics_json, synced, updated_at)
         VALUES (?, ?, ?, datetime('now'))`,
        [cacheKey, JSON.stringify(lines), synced ? 1 : 0],
      );
      this.db.run(
        'DELETE FROM lyrics_cache WHERE cache_key NOT IN (SELECT cache_key FROM lyrics_cache ORDER BY updated_at DESC LIMIT 300)',
      );
      this.save(false);
    } catch (e) {
      console.error('[DB] Error saving lyrics cache:', e);
    }
  }

  // ================= LISTENING STATS =================

  public getStatsSummary(): ListeningStats {
    return libraryStatsSummary(this.db);
  }

  // ================= SMART PLAYLISTS =================

  public getSmartPlaylist(kind: SmartPlaylistKind, limit = 50): SmartPlaylistTrack[] {
    return this.db ? librarySmartPlaylist(this.db, kind, limit) : [];
  }
}
