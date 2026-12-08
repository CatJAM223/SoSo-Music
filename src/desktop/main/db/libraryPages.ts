import type { LibraryDatabase as Database } from './libraryDatabase.ts';
import type {
  ArtistMembership,
  LibraryItems,
  LibraryKind,
  LibraryPage,
  LibraryPageRequest,
  LibraryPlaybackRequest,
  LibraryPlaybackRow,
  LibraryStats,
} from '../../../shared/types/libraryPage';
import type { LikedTrack } from '../../../shared/types';
import { runJsonCompute } from '../../../shared/compute/jsonCompute.ts';
import { libraryQuery, libraryRows, libraryTuples, type LibraryStatement } from './librarySql.ts';

type CanonicalText = (value: string) => string;
type Output = 'validate' | 'page' | 'tracks' | 'compact';
type PagePlan = {
  request: Required<LibraryPageRequest>;
  count: LibraryStatement;
  rows: LibraryStatement;
};

function planPage(input: unknown, output: Output): PagePlan {
  const request =
    input && typeof input === 'object' && !Array.isArray(input)
      ? Object.fromEntries(
          ['kind', 'sort', 'query', 'offset', 'limit'].map((key) => {
            const value = (input as Record<string, unknown>)[key];
            // Keep invalid IPC values distinguishable from omitted defaults on the wire.
            if (value === undefined || value === null || typeof value === 'string')
              return [key, value];
            return [key, typeof value === 'number' && Number.isFinite(value) ? value : false];
          }),
        )
      : null;
  const result = runJsonCompute<PagePlan | { error: string }>('library_policy', {
    op: 'page',
    request,
    output,
  });
  if ('error' in result) throw new TypeError(result.error);
  return result;
}

export function validateLibraryRequest(input: unknown): Required<LibraryPageRequest> {
  return planPage(input, 'validate').request;
}

function prepare(db: Database, canonical: CanonicalText) {
  // The native connection registers the same functions when it opens.
  db.create_function?.('soso_fold', (value: unknown) => String(value ?? '').toLowerCase());
  db.create_function?.('soso_playlist_fold', (value: unknown) =>
    canonical(String(value ?? '')).toLowerCase(),
  );
}

export function readLibraryPage<K extends LibraryKind>(
  db: Database | null,
  input: LibraryPageRequest<K>,
  canonical: CanonicalText,
): LibraryPage<K> {
  const { request, rows, count } = planPage(input, 'page');
  if (!db) throw new Error('Database not initialized');
  prepare(db, canonical);
  // Synchronous SQL uses the same connection state for the count and the page.
  const total = Number(libraryRows<{ n: number }>(db, count)[0]?.n ?? 0);
  const items = libraryRows<LibraryItems[K]>(db, rows);
  if (input.kind === 'playlists') {
    for (const value of items) {
      const row = value as LibraryItems['playlists'];
      row.name = canonical(row.name || '');
      row.description = canonical(row.description || '');
    }
  }
  const nextOffset = runJsonCompute<number | null>('library_policy', {
    op: 'next_offset',
    offset: request.offset,
    total,
    count: items.length,
  });
  return { kind: input.kind, items, total, offset: request.offset, nextOffset };
}

export function readLibraryPlaybackTracks(
  db: Database | null,
  input: LibraryPlaybackRequest,
  canonical: CanonicalText,
): LikedTrack[] {
  const { rows } = planPage({ ...input, kind: 'tracks', offset: 0, limit: 100 }, 'tracks');
  if (!db) throw new Error('Database not initialized');
  prepare(db, canonical);
  return libraryRows<LikedTrack>(db, rows);
}

export function readLibraryPlaybackRows(
  db: Database | null,
  input: LibraryPlaybackRequest,
): LibraryPlaybackRow[] {
  const { rows } = planPage({ ...input, kind: 'tracks', offset: 0, limit: 100 }, 'compact');
  if (!db) throw new Error('Database not initialized');
  prepare(db, (text) => text);
  return libraryTuples<LibraryPlaybackRow>(db, rows);
}

export function readLibraryStats(db: Database | null): LibraryStats {
  if (!db) throw new Error('Database not initialized');
  return libraryRows<LibraryStats>(db, libraryQuery('stats'))[0];
}

export function readSavedAlbumIds(db: Database | null): string[] {
  if (!db) throw new Error('Database not initialized');
  return libraryTuples<[string]>(db, libraryQuery('album_ids')).map(([id]) => String(id));
}

export function readArtistMembership(db: Database | null): ArtistMembership[] {
  if (!db) throw new Error('Database not initialized');
  return libraryRows<ArtistMembership>(db, libraryQuery('artist_membership')).map((row) => ({
    id: String(row.id),
    name: row.name,
  }));
}
