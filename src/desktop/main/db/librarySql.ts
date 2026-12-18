import type { SqlValue } from './libraryDatabase.ts';
import type { LibraryDatabase as Database } from './libraryDatabase.ts';
import { runJsonCompute } from '../../../shared/compute/jsonCompute.ts';
type LibraryStatement = { sql: string; params: SqlValue[] };
export function libraryQuery(action: 'playlist_recommendations'): LibraryStatement {
  return runJsonCompute('library_policy', { op: 'collection', action });
}

export function libraryHistory(
  op: 'disliked' | 'history_read',
  input: { data?: { limit: number; unique: boolean } } = {},
): LibraryStatement {
  return runJsonCompute('library_policy', { op: 'history', request: { op, ...input } });
}

export function libraryRows<T>(db: Database, query: LibraryStatement): T[] {
  const stmt = db.prepare(query.sql);
  try {
    stmt.bind(query.params);
    const results: T[] = [];
    while (stmt.step()) results.push(stmt.getAsObject() as T);
    return results;
  } finally {
    stmt.free();
  }
}
