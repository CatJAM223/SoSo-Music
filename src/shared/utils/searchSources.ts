import type { Track } from '../types/index.ts';
import { providerTrackRef, recordingKey } from '../types/musicDomain.ts';
import { isYouTubeItemDisabled } from '../services/youtubeAvailability.ts';
import { canonicalRecordingKeys } from './recordingIdentity.ts';
import { isSoundCloudPreviewUrl } from './soundcloudPlayback.ts';
import type { SearchSnapshot } from './progressiveSearch.ts';

/**
 * Ranking can suppress a second upload. Expose one alternative per hit from the
 * current search only. Metadata matches must never create permanent aliases.
 */
export function searchSources(
  results: Track[],
  snapshot: SearchSnapshot | undefined,
  youtubeDisabled: boolean,
) {
  const alternatives = new Map<Track, Track>();
  const primary = [...results];
  if (!results.length || !snapshot?.sources?.length) return { primary, alternatives };
  const upload = (track: Track) => {
    const ref = providerTrackRef(track);
    return ref.provider + ':' + ref.providerId;
  };
  const seen = new Set(results.map(upload));
  const candidates = snapshot.sources
    .flatMap((source) => [...source.tracks, ...(source.popular || [])])
    .filter((track) => {
      const id = upload(track);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  if (!candidates.length) return { primary, alternatives };
  const keys = canonicalRecordingKeys([...results, ...candidates]);
  const available = (track: Track) =>
    !track.playbackUnavailable &&
    !isYouTubeItemDisabled(track, youtubeDisabled) &&
    !(providerTrackRef(track).provider === 'soundcloud' && isSoundCloudPreviewUrl(track.preview));
  const options = candidates.map((track, i) => ({
    track,
    source: providerTrackRef(track).provider,
    recording: recordingKey(track),
    key: keys[results.length + i],
  }));
  const used = new Set<Track>();
  results.forEach((hit, index) => {
    const source = providerTrackRef(hit).provider;
    if (source === 'deezer') return;
    const other = source === 'youtube' ? 'soundcloud' : 'youtube';
    const recording = recordingKey(hit);
    let best: Track | undefined;
    for (const option of options) {
      const candidate = option.track;
      if (used.has(candidate) || option.source !== other) continue;
      const linked = option.recording === recording;
      const sameVersion =
        keys[index] &&
        keys[index] === option.key &&
        hit.duration > 0 &&
        candidate.duration > 0 &&
        Math.abs(hit.duration - candidate.duration) <= 2;
      if ((!linked && !sameVersion) || !available(candidate)) continue;
      best ??= candidate;
      if (linked) {
        best = candidate;
        break;
      }
    }
    if (!best) return;
    used.add(best);
    if (!available(hit)) {
      primary[index] = best;
      if (!isYouTubeItemDisabled(hit, youtubeDisabled)) alternatives.set(best, hit);
    } else alternatives.set(hit, best);
  });
  return { primary, alternatives };
}
