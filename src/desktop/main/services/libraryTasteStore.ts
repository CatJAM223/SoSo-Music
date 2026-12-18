import type { TasteDatabase as Database } from '../db/libraryDatabase.ts';
import type { LibraryTasteSummary } from '../../../shared/types/libraryTaste.ts';
import type { LibraryTagEntry, LibraryTasteTrack } from '../../../shared/utils/libraryTaste.ts';

function readLibraryTags(database: Database): Map<string, LibraryTagEntry> {
  const entries = new Map<string, LibraryTagEntry>();
  const statement = database.prepare(
    'SELECT cache_key, genres, updated_at FROM library_genre_tags',
  );
  try {
    while (statement.step()) {
      const row = statement.getAsObject();
      try {
        const genres: unknown = JSON.parse(String(row.genres));
        if (Array.isArray(genres) && genres.every((genre) => typeof genre === 'string'))
          entries.set(String(row.cache_key), { genres, updatedAt: Number(row.updated_at) });
      } catch (error) {
        console.debug('[LibraryTaste] Invalid cached tags:', error);
      }
    }
  } finally {
    statement.free();
  }
  return entries;
}

export interface LibraryTasteSnapshot {
  tracks: readonly LibraryTasteTrack[];
  entries: ReadonlyMap<string, LibraryTagEntry>;
  autoAnalyze: boolean;
}

export interface LibraryTasteWrites {
  put(key: string, genres: string[]): void | Promise<void>;
  setAutoAnalyze(enabled: boolean): void | Promise<void>;
}

type CachedTaste = {
  database: Database;
  revision: number | undefined;
  snapshot?: LibraryTasteSnapshot;
  summary?: LibraryTasteSummary;
};

export class LibraryTasteStore {
  private database: () => Database | null;
  private revision?: () => number;
  private readonly writes: LibraryTasteWrites;
  private cached?: CachedTaste;
  constructor(
    database: () => Database | null,
    writes: LibraryTasteWrites,
    revision?: () => number,
  ) {
    this.database = database;
    this.revision = revision;
    this.writes = writes;
  }

  clearCache(): void {
    this.cached = undefined;
  }

  private cache(database: Database): CachedTaste {
    const revision = this.revision?.();
    if (
      revision !== undefined &&
      this.cached?.database === database &&
      this.cached.revision === revision
    )
      return this.cached;
    const cache = { database, revision };
    // Callers without a mutation generation keep live reads.
    this.cached = revision === undefined ? undefined : cache;
    return cache;
  }

  private readSnapshot(cache: CachedTaste): LibraryTasteSnapshot {
    return (cache.snapshot ??= {
      tracks: this.tracks(),
      entries: this.entries(),
      autoAnalyze: cache.summary?.autoAnalyze ?? this.readAutoAnalyze(cache.database),
    });
  }

  snapshot(): LibraryTasteSnapshot {
    const database = this.database();
    if (database) return this.readSnapshot(this.cache(database));
    this.clearCache();
    return { tracks: [], entries: new Map(), autoAnalyze: false };
  }

  summary(): LibraryTasteSummary {
    const database = this.database();
    if (!database) {
      this.clearCache();
      return {
        totalTracks: 0,
        known: 0,
        matched: 0,
        updatedAt: null,
        autoAnalyze: false,
        genres: [],
      };
    }
    const cache = this.cache(database);
    if (cache.summary) return cache.summary;
    const summary = database.libraryTasteSummary();
    // Preserve the host locale ordering when genres have the same weight.
    summary.genres.sort(
      (left, right) => right.share - left.share || left.name.localeCompare(right.name),
    );
    return (cache.summary = summary);
  }

  tracks(): LibraryTasteTrack[] {
    return this.database()?.libraryTasteCandidates() ?? [];
  }

  entries(): Map<string, LibraryTagEntry> {
    const db = this.database();
    return db ? readLibraryTags(db) : new Map();
  }

  put(key: string, genres: string[]): void | Promise<void> {
    return this.update(() => this.writes.put(key, genres));
  }

  private update(write: () => void | Promise<void>): void | Promise<void> {
    let pending: void | Promise<void> = undefined;
    try {
      pending = write();
      return pending?.finally(() => this.clearCache());
    } finally {
      if (!pending) this.clearCache();
    }
  }

  get autoAnalyze(): boolean {
    const database = this.database();
    if (!database) {
      this.clearCache();
      return false;
    }
    const cache = this.cache(database);
    return (
      cache.summary?.autoAnalyze ?? cache.snapshot?.autoAnalyze ?? this.readAutoAnalyze(database)
    );
  }

  private readAutoAnalyze(database: Database): boolean {
    return (
      database.exec('SELECT auto_analyze FROM library_taste_preferences WHERE id = 1')[0]
        ?.values[0]?.[0] === 1
    );
  }

  setAutoAnalyze(enabled: boolean): void | Promise<void> {
    return this.update(() => this.writes.setAutoAnalyze(enabled));
  }
}
