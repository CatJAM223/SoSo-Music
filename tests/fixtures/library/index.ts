import { LibraryReader } from '../../../src/desktop/main/db/index.ts';
import { RecordingCatalog } from '../../../src/desktop/main/db/recordingCatalog.ts';
import type { TastePolicySnapshot } from '../../../src/shared/types/tastePolicy.ts';
import type { Track } from '../../../src/shared/types/index.ts';
import { loadNativeLibrary, type FixtureDatabase } from './nativeLibrary.ts';

// Keep test setup concise while sending the same commands as the Tauri host.
export class DatabaseManager extends LibraryReader {
  db!: FixtureDatabase;
  private file: string;
  private driver: ReturnType<typeof loadNativeLibrary>;
  statementsFreedCount = 0;
  constructor(file = ':memory:', driver = loadNativeLibrary()) {
    super();
    this.file = file;
    this.driver = driver;
  }
  init() {
    this.db = this.driver.open(this.file);
    const prepare = this.db.prepare.bind(this.db);
    this.db.prepare = (...args) => {
      const statement = prepare(...args);
      const free = statement.free.bind(statement);
      statement.free = () => {
        this.statementsFreedCount++;
        return free();
      };
      return statement;
    };
  }
  getDb() {
    return this.db;
  }
  prepare(sql: string) {
    return this.db.prepare(sql);
  }
  getPersistenceStatus() {
    return { state: this.db.recovered ? 'recovered' : 'ready' };
  }
  flushPending() {
    this.db.backup();
  }
  getTastePolicy(): TastePolicySnapshot {
    return this.db.query('tastePolicy:get');
  }
  private listeners = new Set<(policy: TastePolicySnapshot) => void>();
  onTastePolicyChanged(listener: (policy: TastePolicySnapshot) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private write(command: string, ...args: unknown[]) {
    const observe =
      this.listeners.size && (command === 'tastePolicy:setExcluded' || command === 'db:importData');
    const before = observe ? this.getTastePolicy().revision : undefined;
    const change = this.db.mutate(command, ...args);
    if (change.changed) this.libraryChangedExternally(change.tasteChanged);
    if (observe && change.changed) {
      const policy = this.getTastePolicy();
      if (policy.revision !== before)
        for (const listener of this.listeners) {
          try {
            listener(structuredClone(policy));
          } catch (e) {
            console.warn(e);
          }
        }
    }
    return change.value;
  }
  readonly recordings = Object.assign(new RecordingCatalog(() => this.db), {
    id: (track: Track) => this.recordings.identify([track])[0].recordingId,
    link: (original: Track, replacement: Track) =>
      this.write('library:linkRecordings', { original, replacement }).changed,
  });
  setTasteExcluded(value: unknown) {
    return this.write('tastePolicy:setExcluded', value);
  }
  getStatsSummary() {
    return this.db.query('db:getStats');
  }
  getPlaylists() {
    return this.db.query('db:getPlaylists');
  }
  importData(input: unknown) {
    return this.write('db:importData', input);
  }
  getLikedTracks(...args: unknown[]) {
    return this.db.query('db:getLikedTracks', ...args);
  }
  getLikedTrackIds(...args: unknown[]) {
    return this.db.query('db:getLikedTrackIds', ...args);
  }
  isTrackLiked(...args: unknown[]) {
    return this.db.query('db:isTrackLiked', ...args);
  }
  getSavedAlbums(...args: unknown[]) {
    return this.db.query('db:getSavedAlbums', ...args);
  }
  isAlbumSaved(...args: unknown[]) {
    return this.db.query('db:isAlbumSaved', ...args);
  }
  getFollowedArtists(...args: unknown[]) {
    return this.db.query('db:getFollowedArtists', ...args);
  }
  isArtistFollowed(...args: unknown[]) {
    return this.db.query('db:isArtistFollowed', ...args);
  }
  getPlaylistTracks(...args: unknown[]) {
    return this.db.query('db:getPlaylistTracks', ...args);
  }
  getTrackPlaylistIds(...args: unknown[]) {
    return this.db.query('db:getTrackPlaylistIds', ...args);
  }
  getDislikedTrackIds(...args: unknown[]) {
    return this.db.query('db:getDislikedTrackIds', ...args);
  }
  isTrackDisliked(...args: unknown[]) {
    return this.db.query('db:isTrackDisliked', ...args);
  }
  getSearchHistory(...args: unknown[]) {
    return this.db.query('db:getSearchHistory', ...args);
  }
  getLibraryPage(...args: unknown[]) {
    return this.db.query('db:getLibraryPage', ...args);
  }
  getLibraryStats(...args: unknown[]) {
    return this.db.query('db:getLibraryStats', ...args);
  }
  exportData(...args: unknown[]) {
    return this.db.query('db:exportData', ...args);
  }
  toggleLikeTrack(...args: unknown[]) {
    return this.write('db:toggleLikeTrack', ...args);
  }
  toggleSaveAlbum(...args: unknown[]) {
    return this.write('db:toggleSaveAlbum', ...args);
  }
  toggleFollowArtist(...args: unknown[]) {
    return this.write('db:toggleFollowArtist', ...args);
  }
  createPlaylist(...args: unknown[]) {
    return this.write('db:createPlaylist', ...args);
  }
  updatePlaylist(...args: unknown[]) {
    return this.write('db:updatePlaylist', ...args);
  }
  setPlaylistCover(...args: unknown[]) {
    return this.write('db:setPlaylistCover', ...args);
  }
  deletePlaylist(...args: unknown[]) {
    return this.write('db:deletePlaylist', ...args);
  }
  addTrackToPlaylist(...args: unknown[]) {
    return this.write('db:addTrackToPlaylist', ...args);
  }
  removeTrackFromPlaylist(...args: unknown[]) {
    return this.write('db:removeTrackFromPlaylist', ...args);
  }
  addSearchHistory(...args: unknown[]) {
    return this.write('db:addSearchHistory', ...args);
  }
  clearSearchHistory(...args: unknown[]) {
    return this.write('db:clearSearchHistory', ...args);
  }
  removeSearchHistoryItem(...args: unknown[]) {
    return this.write('db:removeSearchHistoryItem', ...args);
  }
  recordPlaybackSession(...args: unknown[]) {
    return this.write('db:recordPlaybackSession', ...args);
  }
  dislikeTrack(...args: unknown[]) {
    return this.write('db:dislikeTrack', ...args);
  }
  undislikeTrack(...args: unknown[]) {
    return this.write('db:undislikeTrack', ...args);
  }
  addListeningHistory(...args: unknown[]) {
    return this.write('db:addListeningHistory', ...args);
  }
  clearListeningHistory(...args: unknown[]) {
    return this.write('db:clearListeningHistory', ...args);
  }
}
