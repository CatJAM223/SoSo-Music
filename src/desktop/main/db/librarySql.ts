import type { SqlValue } from 'sql.js';
import type { LibraryDatabase as Database, LibraryCursor as Statement } from './libraryDatabase.ts';
import { runJsonCompute } from '../../../shared/compute/jsonCompute.ts';
import { MAX_COMPUTE_INPUT } from '../../../shared/compute/rustCore.ts';
import type {
  ListeningStats,
  SmartPlaylistKind,
  SmartPlaylistTrack,
} from '../../../shared/types/index.ts';

export type LibraryStatement = { sql: string; params: SqlValue[] };
type LibrarySqlRequest = {
  id?: string | number;
  exists?: boolean;
  aliases?: string[];
  data?: object;
};

export function libraryQuery<T = LibraryStatement>(
  action: string,
  input: LibrarySqlRequest = {},
): T {
  return runJsonCompute<T>('library_policy', { op: 'collection', action, ...input });
}

export function libraryHistory<T = LibraryStatement>(
  op: string,
  input: LibrarySqlRequest & { previous?: object } = {},
): T {
  return runJsonCompute<T>('library_policy', { op: 'history', request: { op, ...input } });
}

export function libraryBackup<T>(action: string, input: object = {}): T {
  return runJsonCompute<T>('library_policy', { op: 'backup', action, ...input });
}

export function applyLibraryBackupRows(
  db: Database,
  section: string,
  rows: unknown[],
  timestamp: string,
  cleanUrl: (url?: string) => string,
): number {
  let batch: unknown[] = [];
  let bytes = 0;
  let imported = 0;
  const flush = () => {
    if (!batch.length) return;
    const plan = libraryBackup<{ error?: string; statements: LibraryStatement[]; urls: number[] }>(
      'rows',
      { section, rows: batch, timestamp },
    );
    if (plan.error) throw new Error(plan.error);
    for (const statement of plan.statements) {
      for (const index of plan.urls) {
        statement.params[index] = cleanUrl(statement.params[index] as string);
      }
      libraryExec(db, statement);
    }
    imported += plan.statements.length;
    batch = [];
    bytes = 0;
  };
  for (const row of rows) {
    // Three bytes per UTF-16 unit is an upper bound for JSON encoding after sanitization.
    const upperBound = (JSON.stringify(row)?.length ?? 4) * 3 + 1;
    if (batch.length === 256 || bytes + upperBound > MAX_COMPUTE_INPUT / 4) flush();
    batch.push(row);
    bytes += upperBound;
  }
  flush();
  return imported;
}

export function libraryStatsSummary(db: Database | null): ListeningStats {
  const summarize = (overview?: object, facts?: object) =>
    runJsonCompute<ListeningStats>('library_policy', { op: 'stats_summary', overview, facts });
  if (!db) return summarize();
  try {
    const query = runJsonCompute<LibraryStatement>('library_policy', { op: 'stats_overview' });
    const [overview] = libraryRows<Record<string, unknown>>(db, query);
    const details = runJsonCompute<Record<string, LibraryStatement> | null>('library_policy', {
      op: 'stats_details',
      overview,
    });
    const facts =
      details &&
      Object.fromEntries(
        Object.entries(details).map(([name, statement]) => [name, libraryRows(db, statement)]),
      );
    return summarize(overview, facts ?? undefined);
  } catch (error) {
    console.error('[DB] Error building listening stats:', error);
    return summarize();
  }
}

export function librarySmartPlaylist(
  db: Database,
  kind: SmartPlaylistKind,
  limit: number,
): SmartPlaylistTrack[] {
  const query = runJsonCompute<LibraryStatement | null>('library_policy', {
    op: 'smart_playlist',
    kind,
    limit,
  });
  if (!query) return [];
  try {
    return libraryRows<Record<string, unknown>>(db, query).map((row) => ({
      id: String(row.id),
      title: String(row.title),
      artist: String(row.artist),
      album: String(row.album || ''),
      cover_url: String(row.cover_url || ''),
      preview_url: String(row.preview_url || ''),
      duration: Number(row.duration) || 180,
      play_count: Number(row.play_count) || 0,
    }));
  } catch (error) {
    console.error('[DB] Error building smart playlist:', kind, error);
    return [];
  }
}

function collect<T>(db: Database, query: LibraryStatement, get: (statement: Statement) => T): T[] {
  const stmt = db.prepare(query.sql);
  try {
    stmt.bind(query.params);
    const results: T[] = [];
    while (stmt.step()) results.push(get(stmt));
    return results;
  } finally {
    stmt.free();
  }
}

export function libraryRows<T>(db: Database, query: LibraryStatement): T[] {
  return collect(db, query, (stmt) => stmt.getAsObject() as T);
}

export function libraryTuples<T>(db: Database, query: LibraryStatement): T[] {
  return collect(db, query, (stmt) => stmt.get() as T);
}

export function libraryHas(db: Database, query: LibraryStatement): boolean {
  const stmt = db.prepare(query.sql);
  try {
    stmt.bind(query.params);
    return stmt.step();
  } finally {
    stmt.free();
  }
}

export function libraryExec(db: Database, { sql, params }: LibraryStatement): void {
  db.run(sql, params);
}

export function libraryCommit(db: Database, statements: readonly LibraryStatement[]): void {
  db.run('SAVEPOINT soso_library_write;');
  try {
    for (const statement of statements) libraryExec(db, statement);
    db.run('RELEASE soso_library_write;');
  } catch (error) {
    try {
      db.run('ROLLBACK TO soso_library_write;');
      db.run('RELEASE soso_library_write;');
    } catch (cause) {
      console.warn('[SQLite] Rollback failed:', cause);
    }
    throw error;
  }
}
