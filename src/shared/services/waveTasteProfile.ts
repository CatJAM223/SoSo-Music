import type { Track, TasteProfile } from '../types/index.ts';
import { recordingKey } from '../types/musicDomain.ts';
import { normalizeWaveSeed, waveFamiliarArtists } from '../utils/waveRecommendations.ts';
import {
  getWaveArtistNamesBatch,
  readWaveArtistKeys,
  getWaveArtistKeys,
} from '../utils/waveIdentity.ts';
import { matchesDislikedWaveTrack } from '../utils/waveQueue.ts';

// Preference data belongs to the station. A request can also receive dislikes before the library refreshes.
export function createWaveTasteProfile(
  eligibleTaste: (track: Track) => boolean,
  libraryDisliked: (track: Track) => boolean,
) {
  let tracks: Track[] = [];
  let artists: string[] = [];
  let artistKeys = new Set<string>();
  let known = new Set<string>();
  const dislikes = new Map<
    string,
    { id: Track['id']; title: string; artist: string; recordingId: string }
  >();
  function isWaveDisliked(track: Track) {
    if (libraryDisliked(track)) return true;
    for (const entry of dislikes.values()) if (matchesDislikedWaveTrack(track, entry)) return true;
    return false;
  }
  const eligibleSeed = (track: Track) => eligibleTaste(track) && !isWaveDisliked(track);
  return {
    get tracks() {
      return tracks;
    },
    get familiarArtists() {
      return artists;
    },
    eligibleSeed,
    isWaveDisliked,
    beginRequest() {
      dislikes.clear();
    },
    handleWaveUndislike(id: Track['id']) {
      dislikes.delete(String(id));
    },
    dislike(track: Track, duringRequest: boolean) {
      const disliked = {
        id: track.id,
        title: track.title,
        artist: track.artist?.name || '',
        recordingId: recordingKey(track),
      };
      if (duringRequest) dislikes.set(String(track.id), disliked);
      const matches = (candidate: Track) => matchesDislikedWaveTrack(candidate, disliked);
      tracks = tracks.filter((candidate) => !matches(candidate));
      return matches;
    },
    clearTaste() {
      tracks = [];
      artists = [];
      artistKeys.clear();
    },
    rememberPlayed(recent: readonly Track[]) {
      known = new Set(recent.map(recordingKey));
    },
    apply(data: TasteProfile | undefined, learned: Track[]) {
      const seeds: Track[] = [];
      for (const row of data?.waveSeeds ?? data?.likes ?? []) {
        const track = normalizeWaveSeed(row);
        if (!track || !eligibleSeed(track)) continue;
        seeds.push({ ...track, waveSeedWeight: track.waveSeedWeight ?? 2 });
        if (seeds.length === 54) break;
      }
      tracks = seeds;
      // Older runtimes return full likes even when a compact profile was requested.
      const names = data?.familiarNames
        ? [...new Set([...data.familiarNames, ...getWaveArtistNamesBatch(learned).flat()])]
        : waveFamiliarArtists(data?.likes ?? [], data?.artists ?? [], learned);
      artists = names;
      artistKeys = new Set(readWaveArtistKeys(names.map((artist) => ({ artist }))).flat());
    },
    isNovelTrack(track: Track): number {
      const id = recordingKey(track);
      if (known.has(id) || tracks.some((known) => recordingKey(known) === id)) return 0;
      return getWaveArtistKeys(track).some((artist) => artistKeys.has(artist)) ? 0.5 : 1;
    },
  };
}
