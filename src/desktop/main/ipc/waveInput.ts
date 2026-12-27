import {
  WAVE_ARTIST_FEEDBACK_KEY_LIMIT,
  WAVE_ARTIST_FEEDBACK_LIMIT,
  WAVE_ARTIST_KEY_LIMIT,
  WAVE_HIDDEN_ARTIST_LIMIT,
  WAVE_HISTORY_LIMIT,
} from '../../../shared/utils/waveHistoryLimits.ts';
import {
  WAVE_METHODS,
  readWaveMethodScores,
  readWaveNovelty,
} from '../../../shared/types/wavePolicy.ts';

/** Check sizes before normalization, database reads or recommendation work. */
export function validateWaveContext(value: unknown): void {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError('Invalid wave context');
  const context = value as Record<string, unknown>;
  if (context.opening !== undefined && typeof context.opening !== 'boolean')
    throw new TypeError('Invalid wave opening');
  const energy = context.measuredEnergy;
  const styles = context.styleBias;
  if (
    styles !== undefined &&
    (!Array.isArray(styles) ||
      styles.length > 64 ||
      styles.some(
        (row) =>
          !Array.isArray(row) ||
          row.length !== 2 ||
          typeof row[0] !== 'string' ||
          !/^[a-z ]{1,40}$/.test(row[0]) ||
          !Number.isFinite(row[1]) ||
          row[1] < -2 ||
          row[1] > 1.001,
      ))
  )
    throw new TypeError('Invalid wave style bias');
  if (
    energy !== undefined &&
    (!Array.isArray(energy) ||
      energy.length > 256 ||
      energy.some(
        (row) =>
          !Array.isArray(row) ||
          row.length !== 2 ||
          typeof row[0] !== 'string' ||
          !row[0].length ||
          row[0].length > 128 ||
          !Number.isFinite(row[1]) ||
          row[1] < 0 ||
          row[1] > 1,
      ))
  )
    throw new TypeError('Invalid wave measurements');
  const mixSeed = context.mixSeedId;
  if (
    mixSeed !== undefined &&
    (typeof mixSeed !== 'string' || !mixSeed.length || mixSeed.length > 128)
  )
    throw new TypeError('Invalid wave mix seed');
  const hidden = context.hiddenArtistKeys;
  if (
    hidden !== undefined &&
    (!Array.isArray(hidden) ||
      hidden.length > WAVE_HIDDEN_ARTIST_LIMIT ||
      hidden.some(
        (key) => typeof key !== 'string' || !key.length || key.length > WAVE_ARTIST_KEY_LIMIT,
      ))
  )
    throw new TypeError('Invalid hidden wave artists');
  if (context.novelty !== undefined && !readWaveNovelty(context.novelty))
    throw new TypeError('Invalid wave novelty');
  if (context.methodScores !== undefined) {
    const scores = readWaveMethodScores(context.methodScores);
    const keys = Object.keys(scores ? (context.methodScores as object) : {});
    if (!scores || keys.length > WAVE_METHODS.length || keys.length !== Object.keys(scores).length)
      throw new TypeError('Invalid wave method scores');
  }
  const limits: Record<string, number> = {
    recentTracks: WAVE_HISTORY_LIMIT,
    offeredTracks: 80,
    tasteTracks: 54,
    positiveTracks: 12,
    skippedTracks: 12,
    learnedTracks: 48,
  };
  for (const [key, limit] of Object.entries(limits)) {
    const list = context[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > limit)
      throw new TypeError('Invalid wave context: ' + key);
    validateWaveSeeds(list);
  }
  const feedback = context.artistFeedback;
  if (feedback !== undefined) {
    if (!feedback || typeof feedback !== 'object' || Array.isArray(feedback))
      throw new TypeError('Invalid wave feedback');
    let count = 0;
    for (const key in feedback) {
      if (!Object.prototype.hasOwnProperty.call(feedback, key)) continue;
      if (
        ++count > WAVE_ARTIST_FEEDBACK_LIMIT ||
        key.length > WAVE_ARTIST_FEEDBACK_KEY_LIMIT ||
        !Number.isFinite((feedback as Record<string, unknown>)[key])
      )
        throw new TypeError('Invalid wave feedback');
    }
  }
}
export function validateWaveSeeds(tracks: unknown[]): void {
  for (const value of tracks) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new TypeError('Invalid wave track');
    const track = value as Record<string, any>;
    for (const key of ['title', 'genre', 'recordingId']) {
      if (
        track[key] !== undefined &&
        (typeof track[key] !== 'string' || track[key].length > (key === 'recordingId' ? 1024 : 512))
      )
        throw new TypeError('Invalid wave track');
    }
    const name = typeof track.artist === 'string' ? track.artist : track.artist?.name;
    if (name !== undefined && (typeof name !== 'string' || name.length > 512))
      throw new TypeError('Invalid wave artist');
    if (
      track.tags !== undefined &&
      (!Array.isArray(track.tags) ||
        track.tags.length > 16 ||
        track.tags.some((tag: unknown) => typeof tag !== 'string' || tag.length > 80))
    )
      throw new TypeError('Invalid wave tags');
  }
}
