import type { Track, WaveMood } from '../../../shared/types/index.ts';
import {
  createWaveShowMatcher,
  createWaveSongIdentifier,
  normalizeWaveArtist,
} from '../../../shared/utils/waveIdentity.ts';
import { waveMusicProfile } from '../../../shared/utils/waveMusicProfile.ts';
import { shuffled } from '../../../shared/utils/concurrentTasks.ts';

// Only direct neighbours are eligible. Never walk from a neighbour to an unrelated style.
const families = [
  ['ambient', 'downtempo', 'lo fi', 'chillout'],
  ['ambient', 'shoegaze', 'dream pop'],
  ['lo fi', 'jazz', 'soul', 'rnb'],
  ['hip hop', 'phonk'],
  ['hip hop', 'lo fi', 'rnb'],
  ['phonk', 'hardstyle', 'drum and bass'],
  ['electronic', 'techno', 'house', 'downtempo'],
  ['electronic', 'drum and bass', 'dubstep'],
  ['hardstyle', 'hardcore', 'techno'],
  ['rock', 'alternative rock', 'grunge', 'indie rock'],
  ['post punk', 'indie rock', 'shoegaze'],
  ['metal', 'metalcore', 'nu metal', 'hardcore'],
  ['alternative rock', 'nu metal', 'emo'],
  ['punk', 'post punk', 'emo', 'hardcore'],
  ['pop', 'dream pop', 'indie rock'],
  ['pop', 'soul', 'rnb'],
  ['folk', 'acoustic', 'country'],
  ['classical', 'acoustic', 'ambient'],
  ['reggae', 'soul', 'hip hop'],
];

export function waveModePlan(
  mood: WaveMood,
  genres: readonly string[],
  seeds: readonly Track[],
  artists: readonly string[],
) {
  const personal = seeds.filter(
    (track) => track.waveSeedWeight === 2 || track.waveSeedWeight === 0.25,
  );
  const own = createWaveShowMatcher(personal, artists);
  const familiar = new Set(artists.map(normalizeWaveArtist));
  const identify = createWaveSongIdentifier(artists);
  const isNewArtist = (track: Track) => !identify(track).artists.some((key) => familiar.has(key));
  const styles = new Set([
    ...genres,
    ...personal.flatMap((track) => [...waveMusicProfile(track).styles]),
  ]);
  // Use successful listening as a fallback for a library without classified saves.
  if (!styles.size)
    for (const track of seeds)
      for (const style of waveMusicProfile(track).styles) styles.add(style);
  const nearby = new Set<string>();
  for (const style of styles) {
    for (const family of families) {
      if (family.includes(style))
        for (const next of family) if (!styles.has(next)) nearby.add(next);
    }
  }
  const directed = mood === 'chill' || mood === 'energy';
  const matches = (energy: number) => (mood === 'chill' ? energy < 0 : energy > 0);
  const preferred = [...styles].filter(
    (style) => !directed || matches(waveMusicProfile({ genre: style }).energy),
  );
  const base = shuffled(preferred.slice(0, 8));
  if (mood === 'energy' && !base.length) {
    // When the profile contains no active style, prefer its nearest energetic neighbours.
    base.push(
      ...shuffled([...nearby].filter((style) => waveMusicProfile({ genre: style }).energy > 0)),
    );
    if (!base.length) base.push('phonk', 'metal');
  }
  const related = shuffled([...nearby].slice(0, 12));
  const queries =
    mood === 'discover' && related.length
      ? related.slice(0, 2)
      : mood === 'mix' && related.length
        ? [base[0], related[0]].filter(Boolean)
        : base.slice(0, 2);
  function group(track: Track): NonNullable<Track['waveModeGroup']> {
    if (own(track, undefined, true) >= 0) return 'library';
    const profile = waveMusicProfile(track);
    const tags = [...profile.styles];
    if (directed) {
      if (!matches(profile.energy)) return 'unknown';
      return !preferred.length || tags.some((style) => preferred.includes(style))
        ? 'same'
        : 'nearby';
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
  function energyConfidence(track: Track): number {
    const profile = waveMusicProfile(track);
    if (profile.energy <= 0) return 0;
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
  return { personal, queries, group, directed, matches, isNewArtist, energyConfidence };
}
export type WaveModePlan = ReturnType<typeof waveModePlan>;
