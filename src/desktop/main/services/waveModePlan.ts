import type { Track, WaveMood } from '../../../shared/types/index.ts';
import { recordingKey } from '../../../shared/types/musicDomain.ts';
import { waveExclusionKey } from '../../../shared/utils/waveHistoryLimits.ts';
import {
  createWaveShowMatcher,
  createWaveSongIdentifier,
  normalizeWaveArtist,
} from '../../../shared/utils/waveIdentity.ts';
import { waveMusicProfile } from '../../../shared/utils/waveMusicProfile.ts';
import { isWaveRework } from '../../../shared/utils/waveTrackMetadata.ts';
import { selectStyles } from './waveStyleSelection.ts';

export function waveModePlan(
  mood: WaveMood,
  genres: readonly string[],
  seeds: readonly Track[],
  artists: readonly string[],
  measurements: readonly [string, number][] = [],
  styleBias: readonly [string, number][] = [],
  exposed: readonly Track[] = [],
) {
  const personal = seeds.filter(
    (track) => track.waveSeedWeight === 2 || track.waveSeedWeight === 0.25,
  );
  const own = createWaveShowMatcher(personal, artists);
  const familiar = new Set(artists.map(normalizeWaveArtist));
  const identify = createWaveSongIdentifier(artists);
  const isNewArtist = (track: Track) => !identify(track).artists.some((key) => familiar.has(key));
  const {
    styles,
    nearby,
    queries,
    preferred,
    reserve: additional,
  } = selectStyles(mood, genres, seeds, styleBias, exposed);
  const alternatives =
    mood === 'energy' || mood === 'chill'
      ? additional.filter((key) => !styles.size || nearby.has(key) || styles.has(key)).slice(0, 1)
      : [];
  const directed = mood === 'chill' || mood === 'energy';
  const savedRecordings = new Set(personal.map(recordingKey));
  const measured = new Map(measurements);
  const withMeasurement = (track: Track): Track => {
    const energy = measured.get(waveExclusionKey(track.id));
    return energy === track.waveMeasuredEnergy ? track : { ...track, waveMeasuredEnergy: energy };
  };
  // Keep the search intent separate from tags, including when a radio found the same ID.
  const targeted = new Set<string>();
  const target = (tracks: readonly Track[]) => {
    if (directed) for (const track of tracks) targeted.add(String(track.id));
  };
  const matches = (energy: number) => (mood === 'chill' ? energy < 0 : energy > 0);
  function unrelatedStyle(track: Track) {
    if (!directed || !styles.size || savedRecordings.has(recordingKey(track))) return false;
    const tags = [...waveMusicProfile(track).styles];
    // An uploader's rework must have its own genre evidence. Keep original
    // songs by genre-spanning artists available for scoring.
    return (
      isWaveRework(track) &&
      !isNewArtist(track) &&
      tags.length > 0 &&
      !tags.some((key) => styles.has(key) || nearby.has(key))
    );
  }
  function group(track: Track): NonNullable<Track['waveModeGroup']> {
    if (directed && moodConfidence(track) < 2) return 'unknown';
    if (directed ? savedRecordings.has(recordingKey(track)) : own(track, undefined, true) >= 0)
      return 'library';
    const profile = waveMusicProfile(track);
    const tags = [...profile.styles];
    if (directed) {
      if (!matches(profile.energy)) return 'unknown';
      if (tags.some((style) => preferred.includes(style) || queries.includes(style))) return 'same';
      if (unrelatedStyle(track)) return 'outside';
      if (
        tags.some((style) => styles.has(style) || nearby.has(style) || alternatives.includes(style))
      )
        return 'nearby';
      return tags.length && styles.size ? 'outside' : 'nearby';
    }
    if (!isNewArtist(track)) return 'familiar';
    if (!styles.size || !tags.length) return 'unknown';
    // A subgenre can also carry a broad parent tag (nu metal + metal, indie rock + rock).
    if (
      tags.some(
        (style) =>
          nearby.has(style) &&
          tags.some((parent) => styles.has(parent) && style.endsWith(' ' + parent)),
      )
    )
      return 'nearby';
    if (tags.some((style) => styles.has(style))) return 'same';
    if (tags.some((style) => nearby.has(style))) return 'nearby';
    return 'outside';
  }
  function moodConfidence(track: Track): number {
    const profile = waveMusicProfile(track);
    if (!matches(profile.energy)) return 0;
    if (
      track.waveMeasuredEnergy !== undefined &&
      (track.waveMeasuredEnergy >= 0.72 || track.waveMeasuredEnergy <= 0.44)
    )
      return 2;
    if (mood === 'chill') return track.waveMetadataScope === 'artist' ? 1 : 2;
    const metadata = [track.genre, ...(track.tags || [])].join(' ').toLowerCase();
    if (
      /(?:^|[^\p{L}])(?:ballad|ballads|soft|mellow|slow|sleep|calm|acoustic|chill|ambient|downtempo|lo[ -]?fi|relax|melancholic|баллада|баллады|акустика|спокойное|эмбиент)(?=$|[^\p{L}])/u.test(
        metadata,
      )
    )
      return 0;
    const styles = [...profile.styles];
    if (
      styles.includes('post punk') &&
      !styles.some((style) => style !== 'punk' && preferred.includes(style))
    )
      return 0;
    if (track.waveMetadataScope === 'artist') return 1;
    return 2;
  }
  function reserve(track: Track): boolean {
    if (!targeted.has(String(track.id))) return false;
    const profile = waveMusicProfile(track);
    if (profile.conflicting) return false;
    if (profile.energy !== 0) return moodConfidence(track) === 1;
    // Conflicting classifications are not missing metadata.
    const labels = [track.genre, ...(track.tags ?? [])].filter(Boolean);
    return (
      mood !== 'energy' ||
      !/\b(ballads?|soft|mellow|slow|acoustic|melancholic)\b|баллад|акустик/i.test(labels.join(' '))
    );
  }
  return {
    personal,
    queries,
    additional,
    unclassified: styles.size === 0,
    unrelatedStyle,
    alternatives,
    group,
    directed,
    matches,
    isNewArtist,
    moodConfidence,
    target,
    reserve,
    withMeasurement,
  };
}
export type WaveModePlan = ReturnType<typeof waveModePlan>;
