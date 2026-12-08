import type { LibraryDatabase as Database } from './libraryDatabase.ts';
import { runJsonCompute } from '../../../shared/compute/jsonCompute.ts';

export function initializeLibrarySchema(db: Database): void {
  // The host enables foreign-key enforcement before running the migration savepoint.
  try {
    db.run('PRAGMA foreign_keys = ON;');
  } catch {
    /* Compatibility with older SQLite runtimes. */
  }
  db.run('SAVEPOINT soso_library_schema;');
  try {
    db.run(runJsonCompute<string>('library_policy', { op: 'schema' }));
    const columnNames = (table: 'liked_tracks' | 'playlists') =>
      (db.exec('PRAGMA table_info(' + table + ');')[0]?.values ?? []).map((row) => row[1]);
    const steps = runJsonCompute<string[]>('library_policy', {
      op: 'migrations',
      version: db.exec('PRAGMA user_version;')[0]?.values[0]?.[0],
      liked: columnNames('liked_tracks'),
      playlists: columnNames('playlists'),
    });
    for (const statement of steps) db.run(statement);
    db.run('RELEASE soso_library_schema;');
  } catch (cause) {
    db.run('ROLLBACK TO soso_library_schema;');
    db.run('RELEASE soso_library_schema;');
    throw Object.assign(
      new Error('Не удалось обновить структуру медиатеки. Исходный файл не изменён.'),
      { cause },
    );
  }
}
