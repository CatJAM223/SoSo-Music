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
/** A dislike suppresses this recording's history, including verified provider copies.
 * Keep the original plays for statistics and undo. Other songs by the artist still count. */
export const historyRecordingAllowedSql = `${tasteTrackAllowedSql('s.track_id')}
  AND NOT EXISTS (SELECT 1 FROM disliked_tracks d WHERE d.track_id=s.track_id)
  AND NOT EXISTS (
    SELECT 1 FROM provider_tracks original
    JOIN provider_tracks copy ON copy.recording_id=original.recording_id
    JOIN disliked_tracks d ON d.track_id=copy.legacy_id
    WHERE original.legacy_id=s.track_id
  )`;
// A checkpoint before the play threshold carries no preference. A brief skip
// keeps its original net score of -1 even though it does not increment play_count.
const countedContribution = '(p.counted+p.completed*3+p.repeated*5-p.skipped*2)';
// Raw totals include counted plays and repeats even on a neutral manual transition.
// Apply the same adjustment to the aggregate, recency and playlist exclusions.
const sessionAdjustment =
  '(CASE WHEN p.taste_neutral=1 THEN -' +
  countedContribution +
  ' WHEN p.counted=0 AND p.skipped=1 THEN 1 ELSE 0 END)';
const sessionContribution = '(' + countedContribution + '+' + sessionAdjustment + ')';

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
    ' + COALESCE((SELECT SUM(' +
    sessionAdjustment +
    ') FROM playback_sessions p WHERE p.track_id=' +
    alias +
    '.track_id),0)' +
    ' - COALESCE((SELECT SUM(' +
    sessionContribution +
    ')' +
    ' FROM playback_sessions p JOIN taste_playback_origins o ON o.session_id=p.session_id' +
    " JOIN taste_exclusions x ON x.scope='playlist' AND x.id=o.context_id" +
    ' WHERE p.track_id=' +
    alias +
    ".track_id AND o.kind='playlist'),0))"
  );
}
export function tasteWeightedHistoryScoreSql(alias: string): string {
  const sessions =
    ' FROM playback_sessions p WHERE p.track_id=' +
    alias +
    '.track_id' +
    " AND NOT EXISTS (SELECT 1 FROM taste_playback_origins o JOIN taste_exclusions x ON x.scope='playlist' AND x.id=o.context_id WHERE o.session_id=p.session_id AND o.kind='playlist')";
  const known = '(SELECT COALESCE(SUM(' + sessionContribution + '),0)' + sessions + ')';
  const weighted =
    '(SELECT COALESCE(SUM(' +
    sessionContribution +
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
