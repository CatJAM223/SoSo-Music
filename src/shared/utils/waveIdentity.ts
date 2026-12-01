import { compareWaveSongs } from '../compute/waveSongMatrix.ts';
import { waveLastOffer } from '../compute/wavePool.ts';
import {
  createSongMetadataReader,
  readSongMetadata,
  songMetadataMode,
} from '../compute/songMetadata.ts';
import { cachedWaveText } from '../compute/waveTextCache.ts';
import type { Track } from '../types/index.ts';
import { trackPrint, type TrackPrint } from './trackFingerprint.ts';
import { recordingKey } from '../types/musicDomain.ts';

type WaveTrackLike = { title?: string; artist?: Track['artist'] | string; duration?: number };

/** History is chronological. An equivalent upload inherits the most recent match. */
export function createWaveShowMatcher(
  history: readonly Track[],
  knownArtists: readonly string[] = [],
) {
  const identify = createWaveSongIdentifier([
    ...knownArtists,
    ...getWaveArtistNamesBatch(history).flat(),
  ]);
  const songs = identify.batch(history);
  const positions = new Map(history.map((track, index) => [recordingKey(track), index]));
  const pages: { start: number; songs: WaveSongIdentity[] }[] = [];
  for (let end = songs.length; end > 0;) {
    const start = Math.max(0, end - 256);
    pages.push({ start, songs: songs.slice(start, end) });
    end = start;
  }
  return (track: Track, identity?: WaveSongIdentity, membershipOnly = false): number => {
    const keyMatch = positions.get(recordingKey(track)) ?? -1;
    if (!pages.length || (membershipOnly && keyMatch >= 0)) return keyMatch;
    const song = identity ?? identify(track);
    for (const page of pages) {
      if (page.start + page.songs.length - 1 <= keyMatch) break;
      const position = waveLastOffer(song, page.songs, Math.max(-1, keyMatch - page.start));
      if (position >= 0) return page.start + position;
    }
    return keyMatch;
  };
}

export const normalizeWaveArtist = (name: string): string =>
  cachedWaveText(
    'artist',
    name,
    (artist) => readSongMetadata(songMetadataMode.artistKey, [{ artist }])[0].names[0],
  );

export function getWaveArtistNames(track: WaveTrackLike | string): string[] {
  return getWaveArtistNamesBatch([typeof track === 'string' ? { artist: track } : track])[0];
}

export function getWaveArtistNamesBatch(tracks: readonly WaveTrackLike[]): string[][] {
  return readSongMetadata(songMetadataMode.waveArtists, tracks).map(({ names }) => names);
}

export function getWaveArtistKeys(
  track: WaveTrackLike,
  knownArtists: readonly string[] = [],
): string[] {
  return readWaveArtistKeys([track], knownArtists)[0];
}

export function readWaveArtistKeys(
  tracks: readonly WaveTrackLike[],
  knownArtists: readonly string[] = [],
): string[][] {
  return createSongMetadataReader(knownArtists)(songMetadataMode.artistKeys, tracks).map(
    ({ names }) => names,
  );
}

export function matchesWaveArtist(track: WaveTrackLike, artist: string): boolean {
  const keys = getWaveArtistKeys(track, [artist]);
  return getWaveArtistNames(artist).some((name) => keys.includes(normalizeWaveArtist(name)));
}

export function hasHiddenWaveArtist(track: WaveTrackLike, keys: readonly string[]): boolean {
  return keys.length > 0 && getWaveArtistKeys(track, keys).some((key) => keys.includes(key));
}

/** Exclude non-song uploads from automated radio, without affecting normal search. */
export function isWaveNonMusic(track: { title?: string }): boolean {
  return /\b(?:amv|parody|snippet|teaser|trailer|karaoke|reaction|tutorial|type[\s-]*beat|podcast)\b|пароди|сниппет|тизер|караоке|минусовка|реакция|подкаст/i.test(
    track.title || '',
  );
}

export interface WaveSongIdentity {
  print: TrackPrint;
  artists: string[];
}

export function buildWaveSongIdentity(
  track: WaveTrackLike,
  knownArtists: readonly string[] = [],
): WaveSongIdentity {
  return createWaveSongIdentifier(knownArtists)(track);
}

export function createWaveSongIdentifier(knownArtists: readonly string[], dailyCredits = false) {
  const read = createSongMetadataReader(knownArtists);
  const mode = dailyCredits ? songMetadataMode.dailyArtistKeys : songMetadataMode.identity;
  const batch = (tracks: readonly WaveTrackLike[]): WaveSongIdentity[] =>
    read(mode, tracks).map((row, index) => ({
      artists: row.names,
      print: trackPrint(row, Number.isFinite(tracks[index].duration) ? tracks[index].duration! : 0),
    }));
  return Object.assign((track: WaveTrackLike) => batch([track])[0], { batch });
}

export function areSameWaveSong(a: WaveSongIdentity, b: WaveSongIdentity): boolean {
  return compareWaveSongs(a, b);
}
