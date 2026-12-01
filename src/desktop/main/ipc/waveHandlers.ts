import { validateWaveContext, validateWaveSeeds } from './waveInput.ts';
import { waveTasteSnapshot } from '../services/waveTasteSnapshot.ts';
import { identifyCatalogTracks } from '../services/recordingCatalog.ts';
import {
  createTasteTrackExclusionMatcher,
  filterTasteContext,
  isTasteEligible,
} from '../../../shared/utils/tastePolicy.ts';
import type { IpcMain } from 'electron';
import type { DatabaseManager } from '../db/index.ts';
import type { WaveBatchContext, WaveMood } from '../../../shared/types/index.ts';
import {
  normalizeWaveBatchContext,
  normalizeWaveSeed,
} from '../../../shared/utils/waveRecommendations.ts';
import { MusicAggregatorService } from '../services/musicAggregator.ts';
import { WaveBatchRequestRegistry } from '../services/waveBatchRequestRegistry.ts';
import { matchesDislikedWaveTrack } from '../../../shared/utils/waveQueue.ts';
import { WAVE_EXCLUSION_LIMIT } from '../../../shared/utils/waveHistoryLimits.ts';

export function registerWaveHandlers(ipc: IpcMain, db: DatabaseManager): void {
  const requests = new WaveBatchRequestRegistry();
  ipc.handle('music:cancelWaveBatch', (event, requestId: unknown) =>
    requests.cancel(event.sender, requestId),
  );
  ipc.handle(
    'music:getWaveBatch',
    async (
      event,
      mood?: WaveMood,
      provided?: unknown[],
      excluded?: (string | number)[],
      context?: WaveBatchContext,
      requestId?: string,
    ) => {
      if (
        mood !== undefined &&
        !['default', 'energy', 'chill', 'mix', 'favorites', 'discover'].includes(mood)
      )
        throw new TypeError('Invalid wave mood');
      if (provided !== undefined && (!Array.isArray(provided) || provided.length > 64))
        throw new TypeError('Invalid wave seeds');
      if (
        excluded !== undefined &&
        (!Array.isArray(excluded) ||
          excluded.length > WAVE_EXCLUSION_LIMIT ||
          excluded.some(
            (id) =>
              !['string', 'number'].includes(typeof id) ||
              (typeof id === 'number' && !Number.isFinite(id)) ||
              String(id).length > 128,
          ))
      )
        throw new TypeError('Invalid wave exclusions');
      if (provided) validateWaveSeeds(provided);
      validateWaveContext(context);
      context = normalizeWaveBatchContext(context);
      const request = requests.begin(event.sender, requestId);
      try {
        const revision = db.getChangeRevision?.();
        const snapshot = waveTasteSnapshot(db);
        const policy = db.getTastePolicy();
        const { disliked } = snapshot;
        const dislikedTracks = db.getDislikedWaveTracks();
        const providedSeeds = (provided ?? [])
          .slice(0, 8)
          .map(normalizeWaveSeed)
          .filter((track) => track !== null && isTasteEligible(track, policy));
        const mixSeed = providedSeeds.find((track) => String(track?.id) === context?.mixSeedId);
        if (context?.mixSeedId && !mixSeed) return [];
        const seeds = mixSeed
          ? [mixSeed]
          : [...snapshot.waveSeeds, ...providedSeeds].filter((track) => track !== null);
        const batch = await MusicAggregatorService.getWaveBatch(
          mood,
          seeds,
          [
            ...(excluded ?? []),
            ...disliked,
            ...policy.exclusions.filter((rule) => rule.scope === 'track').map((rule) => rule.id),
          ],
          [
            ...snapshot.artists,
            ...snapshot.likes.map((track) => ({ name: track.artist })),
            ...(context?.learnedTracks || [])
              .filter((track) => isTasteEligible(track, policy))
              .map((track) => ({ name: track.artist?.name || '' })),
          ],
          dislikedTracks,
          normalizeWaveBatchContext({
            ...filterTasteContext(context || {}, policy),
            mixSeedId: mixSeed ? String(mixSeed.id) : undefined,
            tasteTracks:
              context?.tasteRevision === snapshot.revision && Array.isArray(context.tasteTracks)
                ? context.tasteTracks.filter((track) => isTasteEligible(track, policy))
                : snapshot.waveSeeds,
          }),
          request.signal,
        );
        request.signal.throwIfAborted();
        const tracks = identifyCatalogTracks(batch);
        const latestDislikes =
          revision === db.getChangeRevision?.() && revision !== undefined
            ? dislikedTracks
            : db.getDislikedWaveTracks();
        const tasteExcluded = createTasteTrackExclusionMatcher(
          revision === db.getChangeRevision?.() && revision !== undefined
            ? policy
            : db.getTastePolicy(),
        );
        return tracks.filter(
          (track) =>
            !tasteExcluded(track) &&
            !latestDislikes.some((disliked) => matchesDislikedWaveTrack(track, disliked)),
        );
      } catch (error) {
        if (request.signal.aborted) return [];
        throw error;
      } finally {
        request.finish();
      }
    },
  );
}
