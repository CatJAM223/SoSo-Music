import { RecordingCatalog } from './recordingCatalog.ts';
import {
  historyRecordingAllowedSql,
  tasteTrackAllowedSql,
  tastePlaylistAllowedSql,
  tasteWeightedHistoryScoreSql,
} from '../services/tastePolicyStore.ts';
import { isTasteEligible } from '../../../shared/utils/tastePolicy.ts';
import { libraryHistory, libraryQuery, libraryRows } from './librarySql.ts';
import type {
  LibraryDatabase,
  NativeLibraryReader,
  NativeLibraryReads,
} from './libraryDatabase.ts';
import type { LikedTrack, PlaylistTrack } from '../../../shared/types/index.ts';
import { fixMojibake, decodeHtmlEntities } from '../../../shared/utils/formatters.ts';

/** Read operations shared by the recommendation service and the migration fixtures. */
export abstract class LibraryReader {
  abstract readonly recordings: RecordingCatalog;
  abstract readonly db: LibraryDatabase | null;
  abstract getLikedTracks(): LikedTrack[];
  abstract getTastePolicy(): NativeLibraryReads['tastePolicy:get'];
  protected changeRevision = 0;
  private libraryTasteRevision = 0;
  private libraryTasteChanged?: () => void;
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
  public libraryChangedExternally(tasteChanged: boolean): void {
    this.changeRevision++;
    if (tasteChanged) this.publishLibraryTasteChange();
  }
  public setLibraryTasteChangedHandler(listener: () => void): void {
    this.libraryTasteChanged = listener;
  }
  protected publishLibraryTasteChange(): void {
    this.libraryTasteRevision++;
    this.libraryTasteChanged?.();
  }
  protected withRecordingIds<T extends object>(rows: T[], readId: (row: T) => string): T[] {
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

  public getScrobbledTopArtists(limit = 20): { name: string; score: number }[] {
    if (!this.db) return [];
    const stmt = this.db.prepare(`
      SELECT s.artist, SUM(${tasteWeightedHistoryScoreSql('s')}) AS score
      FROM track_scrobbles s
      WHERE ${historyRecordingAllowedSql}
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
    const stmt = this.db.prepare(`
      SELECT s.track_id AS id, s.title, s.artist,
             COALESCE(CASE WHEN l.duration>0 THEN l.duration END,
               (SELECT h.duration FROM listening_history h
                WHERE h.track_id=s.track_id AND h.duration>0
                ORDER BY h.played_at DESC, h.id DESC LIMIT 1), 180) AS duration,
             ${tasteWeightedHistoryScoreSql('s')} AS score
      FROM track_scrobbles s
      LEFT JOIN liked_tracks l ON l.deezer_id = s.track_id
      WHERE ${historyRecordingAllowedSql} AND ${tasteWeightedHistoryScoreSql('s')} > 0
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
}

/** The Tauri host owns migrations, mutations and backups. */
export class LibraryServiceReader extends LibraryReader {
  readonly db: NativeLibraryReader;
  readonly recordings = new RecordingCatalog(() => this.db);

  constructor(database: NativeLibraryReader) {
    super();
    this.db = database;
  }

  getTastePolicy() {
    return this.db.readLocal('tastePolicy:get');
  }
  getLikedTracks() {
    return this.db.readLocal('db:getLikedTracks');
  }
  getDislikedTrackIds() {
    return this.db.readLocal('db:getDislikedTrackIds');
  }
  getFollowedArtists() {
    return this.db.readLocal('db:getFollowedArtists');
  }
}
