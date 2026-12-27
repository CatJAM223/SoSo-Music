import type { Track } from '../../../shared/types/index.ts';
import type { LibraryTasteService } from './libraryTaste.ts';
import type { WaveModePlan } from './waveModePlan.ts';

export async function selectMoodRecordings(
  tracks: Track[],
  plan: WaveModePlan,
  taste?: LibraryTasteService,
  signal?: AbortSignal,
) {
  const candidates = tracks.map(plan.withMeasurement);
  const known = candidates.filter((track) => plan.moodConfidence(track) === 2);
  const sources = new Set(known.map((track) => track.source));
  const checked = new Map<Track['id'], Track>();
  if (taste?.checkEnergyTracks) {
    // Keep a single verification budget across providers. A full catalogue on
    // one service should not prevent checking an unclassified second service.
    const uncertain = candidates.filter((track) => {
      const confidence = plan.moodConfidence(track);
      return (
        (known.length < 5 || !sources.has(track.source)) &&
        (confidence === 1 ||
          (confidence === 0 &&
            !track.genre &&
            !track.tags?.length &&
            track.waveMeasuredEnergy === undefined))
      );
    });
    const priority = (t: Track) =>
      Number(!sources.has(t.source)) * 4 + plan.moodConfidence(t) * 2 + Number(plan.reserve(t));
    uncertain.sort((a, b) => priority(b) - priority(a));
    if (uncertain.length) {
      for (const track of await taste.checkEnergyTracks(uncertain.slice(0, 6), signal)) {
        if (track.genre || track.tags?.length) checked.set(track.id, track);
      }
    }
    signal?.throwIfAborted();
  }
  const resolved = candidates
    .map((track) => checked.get(track.id) ?? track)
    .filter((track) => !plan.unrelatedStyle(track));
  const confirmed = resolved.filter((track) => plan.moodConfidence(track) === 2);
  for (const track of confirmed) sources.add(track.source);
  const reserve = resolved.filter((track) => !sources.has(track.source) && plan.reserve(track));
  const counts = new Map<Track['source'], number>();
  const affinity = (track: Track) =>
    2 * plan.moodConfidence(track) + Number(!plan.isNewArtist(track));
  for (const track of reserve.sort((a, b) => affinity(b) - affinity(a))) {
    const n = counts.get(track.source) || 0;
    if (n >= 12) continue;
    counts.set(track.source, n + 1);
    confirmed.push(track);
  }
  return confirmed;
}
