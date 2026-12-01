import type { Track } from '../types/index.ts';
import {
  createWaveSongIdentifier,
  getWaveArtistNames,
  getWaveArtistNamesBatch,
  isWaveNonMusic,
} from './waveIdentity.ts';
import { createSongDeduplicator } from '../compute/waveSongMatrix.ts';
import { withWaveTextCache } from '../compute/waveTextCache.ts';
import { decisionPacket, encodeSongs, numericNames } from '../compute/songPacket.ts';
import { runRustCompute } from '../compute/rustCore.ts';
import { isWaveMixOrPodcast, isWaveTempoEdit } from './waveQueue.ts';

/** Automated song lists require a measured duration; ordinary search stays unrestricted. */
export function isDiscoverySong(track: Track): boolean {
  const duration = Number(track.duration);
  const artist = typeof track.artist === 'string' ? track.artist : track.artist?.name;
  return (
    !!track.id &&
    !!track.title?.trim() &&
    !!artist?.trim() &&
    !/^unknown(?: artist)?$/i.test(artist.trim()) &&
    !track.playbackUnavailable &&
    Number.isFinite(duration) &&
    duration >= 40 &&
    duration <= 900 &&
    !isWaveNonMusic(track) &&
    !isWaveMixOrPodcast(track) &&
    !isWaveTempoEdit(track) &&
    !/\b(?:cover|fan[\s-]*made|fan[\s-]*remake|playlist|full concert|mix\s*tape)\b|кавер|полный концерт|\b\d+\s*(?:hours?|hrs?|час(?:а|ов)?|ч\.)\b|24\s*\/\s*7/i.test(
      track.title,
    )
  );
}

/** Keep provider ranking and the first version of a song, including cross-service reuploads. */
export function cleanDiscoveryTracks(tracks: Track[], limit = tracks.length): Track[] {
  if (limit <= 0) return [];
  return withWaveTextCache(() => {
    const candidates = tracks.filter(isDiscoverySong);
    if (candidates.length <= 1) return candidates;
    const capacity = Math.min(candidates.length, Math.ceil(limit || candidates.length));
    if (capacity === 1) return candidates.slice(0, 1);
    // Keep credits from the whole input, including tracks that did not pass the chart filter.
    const selected = selectDiscoveryTracks(tracks, candidates, capacity);
    if (selected) return selected;

    // Oversized input still uses bounded Rust comparisons in the original provider order.
    const artists = tracks.flatMap((track) => getWaveArtistNames(track));
    const songs = createSongDeduplicator(candidates, createWaveSongIdentifier(artists));
    const seen = new Set<string>();
    const result: Track[] = [];
    for (let index = 0; index < candidates.length && result.length < capacity; index++) {
      const track = candidates[index];
      const key = `${track.source}:${track.id}`;
      if (seen.has(key) || songs.hasDuplicate(index)) continue;
      seen.add(key);
      songs.accept(index);
      result.push(track);
    }
    return result;
  });
}

function selectDiscoveryTracks(
  tracks: Track[],
  candidates: Track[],
  capacity: number,
): Track[] | null {
  if (capacity > 8192) return null;
  try {
    const artists = getWaveArtistNamesBatch(tracks).flat();
    const identify = createWaveSongIdentifier(artists);
    const identities: ReturnType<typeof identify.batch> = [];
    // Chart limits often fit near the top. Expand only if duplicates leave slots unfilled.
    for (let count = Math.min(candidates.length, Math.max(32, capacity + 16)); count <= 8192;) {
      const batch = candidates.slice(0, count);
      identities.push(...identify.batch(batch.slice(identities.length)));
      const { bytes, tail } = decisionPacket(encodeSongs(identities), 4 + count * 4);
      const keys = numericNames();
      tail.setUint32(0, capacity, true);
      batch.forEach((track, i) =>
        tail.setUint32(4 + i * 4, keys.id(`${track.source}:${track.id}`), true),
      );
      const result = runRustCompute('select_discovery', bytes);
      if (result.length % 4 || result.length > capacity * 4)
        throw Error('Invalid Rust discovery selection size');
      if (result.length === capacity * 4 || count === candidates.length) {
        const view = new DataView(result.buffer, result.byteOffset, result.byteLength);
        let previous = -1;
        return Array.from({ length: result.length / 4 }, (_, index) => {
          const row = view.getUint32(index * 4, true);
          if (row <= previous || row >= count) throw Error('Invalid Rust discovery track index');
          previous = row;
          return batch[row];
        });
      }
      count = Math.min(candidates.length, count * 2);
    }
    return null;
  } catch (error) {
    if (
      error instanceof Error &&
      /exceeds? (?:compute )?limits?|Unsupported song identity|Too many compute identifiers|Rust compute rejected the input/.test(
        error.message,
      )
    )
      return null;
    throw error;
  }
}
