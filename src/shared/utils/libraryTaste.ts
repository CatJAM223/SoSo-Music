import { numericNames, encodeNumbers } from '../compute/songPacket.ts';
import { runRustCompute } from '../compute/rustCore.ts';
import { runJsonCompute } from '../compute/jsonCompute.ts';
import type { LibraryTasteGenre } from '../types/libraryTaste.ts';
import { waveMusicProfile } from './waveMusicProfile.ts';

export interface LibraryTasteTrack {
  id: string;
  title: string;
  artist: string;
  liked: boolean;
}

export function lastFmTrackTitle(title: string, artist: string): string {
  return runJsonCompute('library_policy', { op: 'library_taste_title', title, artist });
}

export function libraryTasteKey({
  title,
  artist,
}: Pick<LibraryTasteTrack, 'title' | 'artist'>): string {
  return runJsonCompute('library_policy', { op: 'library_taste_track_key', title, artist });
}

export function libraryArtistKey(artist: string): string {
  return runJsonCompute('library_policy', { op: 'library_taste_artist_key', artist });
}

export function libraryGenreNames(tags: readonly string[]): string[] {
  return [...waveMusicProfile({ tags: [...tags] }).styles];
}

export interface LibraryTagEntry {
  genres: string[];
  updatedAt: number;
}

export function libraryGenreAffinity(
  styles: ReadonlySet<string>,
  genres: readonly LibraryTasteGenre[],
): number {
  const names = numericNames();
  const ids = [...styles].map(names.id);
  const words = [ids.length, ...ids, genres.length];
  for (const genre of genres) words.push(names.id(genre.name), genre.share);
  const result = runRustCompute('genre_affinity', encodeNumbers(words));
  if (result.length !== 8) throw Error('Invalid Rust genre score');
  return new DataView(result.buffer, result.byteOffset, 8).getFloat64(0, true);
}
