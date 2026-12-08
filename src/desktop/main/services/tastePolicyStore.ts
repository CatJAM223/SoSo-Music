import { requireRustCompute } from '../../../shared/compute/rustCore.ts';
import type { LibraryDatabase as Database } from '../db/libraryDatabase.ts';
import type {
  TasteExclusionChange,
  TastePolicySnapshot,
} from '../../../shared/types/tastePolicy.ts';
import { tasteContextId, tasteTrackId } from '../../../shared/utils/tastePolicy.ts';
/** Expressions below are internal SQL identifiers, never IPC input. */
export function tasteTrackAllowedSql(expression: string): string {
  const canonical =
    'CASE WHEN substr(' +
    expression +
    ",1,3)='dz_' THEN substr(" +
    expression +
    ',4) ELSE ' +
    expression +
    ' END';
  return (
    "NOT EXISTS (SELECT 1 FROM taste_exclusions tx WHERE tx.scope='track' AND tx.id=(" +
    canonical +
    '))'
  );
}
export function tastePlaylistAllowedSql(expression: string): string {
  return (
    "NOT EXISTS (SELECT 1 FROM taste_exclusions px WHERE px.scope='playlist' AND px.id=" +
    expression +
    ')'
  );
}
/** Subtract only attributed ignored sessions; legacy events remain unattributed. Raw statistics survive. */
export function tasteHistoryScoreSql(alias: string): string {
  return (
    '(' +
    alias +
    '.complete_count*3 + ' +
    alias +
    '.repeat_count*5 + ' +
    alias +
    '.play_count - ' +
    alias +
    '.skip_count*2' +
    ' - COALESCE((SELECT SUM(1+p.completed*3+p.repeated*5-p.skipped*2)' +
    ' FROM playback_sessions p JOIN taste_playback_origins o ON o.session_id=p.session_id' +
    " JOIN taste_exclusions x ON x.scope='playlist' AND x.id=o.context_id" +
    ' WHERE p.track_id=' +
    alias +
    ".track_id AND o.kind='playlist'),0))"
  );
}
/** SQL retrieves facts. Rust applies recency and bounds unattributed legacy evidence. */
export function registerTasteScoring(db: Database): void {
  db.create_function?.('soso_taste_weight', (age) =>
    requireRustCompute().taste_age_weight(Number(age)),
  );
  db.create_function?.('soso_taste_score', (raw, known, weighted, age) =>
    requireRustCompute().taste_history_score(
      Number(raw),
      Number(known),
      Number(weighted),
      Number(age),
    ),
  );
}
export function tasteWeightedHistoryScoreSql(alias: string): string {
  const contribution = '(1+p.completed*3+p.repeated*5-p.skipped*2)';
  const sessions =
    ' FROM playback_sessions p WHERE p.track_id=' +
    alias +
    '.track_id' +
    " AND NOT EXISTS (SELECT 1 FROM taste_playback_origins o JOIN taste_exclusions x ON x.scope='playlist' AND x.id=o.context_id WHERE o.session_id=p.session_id AND o.kind='playlist')";
  const known = '(SELECT COALESCE(SUM(' + contribution + '),0)' + sessions + ')';
  const weighted =
    '(SELECT COALESCE(SUM(' +
    contribution +
    "*soso_taste_weight((julianday('now')-julianday(p.started_at))*86400000)),0)" +
    sessions +
    ')';
  const legacyAge =
    "(julianday('now')-julianday(COALESCE((SELECT MIN(p.started_at) FROM playback_sessions p WHERE p.track_id=" +
    alias +
    '.track_id),' +
    alias +
    '.last_played_at)))*86400000';
  return (
    'soso_taste_score(' +
    tasteHistoryScoreSql(alias) +
    ',' +
    known +
    ',' +
    weighted +
    ',' +
    legacyAge +
    ')'
  );
}

export class TastePolicyStore {
  private database: () => Database | null;
  private save: () => void;
  constructor(database: () => Database | null, save: () => void) {
    this.database = database;
    this.save = save;
  }
  snapshot(): TastePolicySnapshot {
    const db = this.database();
    if (!db) return { revision: -1, exclusions: [] };
    const revision = Number(
      db.exec('SELECT revision FROM taste_policy_revision WHERE id=1')[0]?.values[0]?.[0] || 0,
    );
    const rows =
      db.exec('SELECT scope,id,label FROM taste_exclusions ORDER BY scope,id')[0]?.values || [];
    return {
      revision,
      exclusions: rows.map((row) => ({
        scope: row[0] as 'track' | 'playlist',
        id: String(row[1]),
        label: String(row[2]),
      })),
    };
  }
  set(value: unknown): TastePolicySnapshot {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new TypeError('Invalid taste exclusion');
    const input = value as TasteExclusionChange;
    if (!['track', 'playlist'].includes(input.scope) || typeof input.excluded !== 'boolean')
      throw new TypeError('Invalid taste exclusion');
    const id = input.scope === 'track' ? tasteTrackId(input.id) : tasteContextId(input.id);
    if (!id || (input.label !== undefined && typeof input.label !== 'string'))
      throw new TypeError('Invalid taste identity');
    const db = this.database();
    if (!db) throw new Error('Database unavailable');
    const current = this.snapshot(),
      existing = current.exclusions.some((row) => row.scope === input.scope && row.id === id);
    if (existing === input.excluded) return current;
    if (input.excluded && current.exclusions.length >= 10000)
      throw new Error('Too many taste exclusions');
    db.run('BEGIN TRANSACTION');
    try {
      if (input.excluded)
        db.run('INSERT INTO taste_exclusions(scope,id,label) VALUES(?,?,?)', [
          input.scope,
          id,
          String(input.label || '').slice(0, 500),
        ]);
      else db.run('DELETE FROM taste_exclusions WHERE scope=? AND id=?', [input.scope, id]);
      db.run('UPDATE taste_policy_revision SET revision=revision+1 WHERE id=1');
      db.run('COMMIT');
    } catch (error) {
      db.run('ROLLBACK');
      throw error;
    }
    this.save();
    return this.snapshot();
  }
}
