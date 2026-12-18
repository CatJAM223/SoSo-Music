import type { WaveMethodScores } from '../../../shared/types/wavePolicy.ts';
import { runJsonCompute } from '../../../shared/compute/jsonCompute.ts';

/** An artist slot costs the same regardless of how that artist was picked. */
export function allocateWaveArtistSearch(
  scores: WaveMethodScores | undefined,
  familiarAvailable: number,
  similarAvailable: number,
  random = Math.random,
): [number, number] {
  type Slots = [number, number];
  const [preferred, alternate] = runJsonCompute<[Slots, [number, Slots] | null]>('wave_scheduler', {
    op: 'artist_search_slots',
    familiar: familiarAvailable,
    similar: similarAvailable,
    artistScore: scores?.artist,
    similarScore: scores?.similar,
  });
  return alternate && random() < alternate[0] ? alternate[1] : preferred;
}
