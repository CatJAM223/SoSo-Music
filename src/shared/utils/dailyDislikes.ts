import {
  blockedDailySongs,
  chooseDailySongs,
  updateDailyArtistRejections,
  type ArtistRejections,
  type DailySong,
} from '../compute/dailySelection.ts';
import { requireRustCompute } from '../compute/rustCore.ts';
import type { Track } from '../types/index.ts';
import { recordingKey } from '../types/musicDomain.ts';
import { tasteTrackId } from './tastePolicy.ts';
import {
  createWaveSongIdentifier,
  getWaveArtistNamesBatch,
  normalizeWaveArtist,
} from './waveIdentity.ts';

export interface DailyDislikedTrack {
  id: string | number;
  recordingId?: string;
  title: string;
  artist: string;
}

const PAGE_SIZE = 512;
function* pages<T>(rows: readonly T[], size = PAGE_SIZE): Generator<T[]> {
  for (let offset = 0; offset < rows.length; offset += size)
    yield rows.slice(offset, offset + size);
}

function encode(
  rows: readonly (Track | DailyDislikedTrack)[],
  identify: ReturnType<typeof createWaveSongIdentifier>,
): DailySong[] {
  return identify.batch(rows).map((song, index) => ({
    id: tasteTrackId(rows[index].id),
    recording: recordingKey(rows[index]),
    song,
  }));
}

/** Persisted track dislikes are the source of truth; undo needs no separate artist ban. */
export function createDailyDislikePolicy(disliked: readonly DailyDislikedTrack[]) {
  const knownArtists = [
    ...new Set([...pages(disliked)].flatMap((page) => getWaveArtistNamesBatch(page).flat())),
  ];
  const identifyDisliked = createWaveSongIdentifier(knownArtists, true);
  const rejectedPages = [...pages(disliked)].map((page) => encode(page, identifyDisliked));
  const counts = new Map<string, ArtistRejections>();
  for (const page of rejectedPages) {
    for (const batch of pages(page, 64)) updateDailyArtistRejections(batch, counts);
  }
  const knownArtistKeys = new Set(knownArtists.map(normalizeWaveArtist));
  const rejectionCount = (track: Pick<Track, 'title' | 'artist'>) =>
    Math.max(0, ...identifyDisliked(track).artists.map((artist) => counts.get(artist)?.count ?? 0));
  const accepts = (track: Track) => {
    if (!rejectedPages.length) return true;
    const candidate = encode([track], identifyDisliked);
    return rejectedPages.every((page) => !blockedDailySongs(candidate, page)[0]);
  };
  const libraryIndexes = new WeakMap<
    Track[],
    {
      identify: ReturnType<typeof createWaveSongIdentifier>;
      encoded: DailySong[][];
    }
  >();

  function* select(
    candidates: Track[],
    known: Track[],
    preserve: number,
    reuseImmutableKnown = false,
  ): Generator<void, Track[]> {
    if (!candidates.length) return [];
    let index = reuseImmutableKnown ? libraryIndexes.get(known) : undefined;
    if (!index) {
      const names = new Set(knownArtists);
      for (const page of pages(known)) {
        for (const namesInTrack of getWaveArtistNamesBatch(page))
          for (const name of namesInTrack) names.add(name);
        if (known.length > PAGE_SIZE) yield;
      }
      index = { identify: createWaveSongIdentifier([...names]), encoded: [] };
      if (reuseImmutableKnown) libraryIndexes.set(known, index);
    }
    const rows = [...pages(candidates)].flatMap((page) => encode(page, index.identify));
    let remaining = rows.map((row, at) => ({
      ...row,
      at,
      retained: at < preserve,
      unavailable: candidates[at].playbackUnavailable,
    }));
    for (let offset = 0; remaining.length && offset < known.length; offset += PAGE_SIZE) {
      const page = offset / PAGE_SIZE;
      const entries = (index.encoded[page] ??= encode(
        known.slice(offset, offset + PAGE_SIZE),
        index.identify,
      ));
      const blocked = blockedDailySongs(remaining, entries);
      remaining = remaining.filter((_, at) => !blocked[at]);
      if (known.length > PAGE_SIZE) yield;
    }
    for (const page of rejectedPages) {
      if (!remaining.length) break;
      const blocked = blockedDailySongs(remaining, page);
      remaining = remaining.filter((_, at) => !blocked[at]);
      if (disliked.length > PAGE_SIZE) yield;
    }
    return chooseDailySongs(remaining, counts).map((at) => candidates[remaining[at].at]);
  }

  return {
    artistFeedback: Object.fromEntries(
      [...knownArtistKeys].map((artist) => [
        artist,
        requireRustCompute().daily_artist_feedback(counts.get(artist)?.count ?? 0),
      ]),
    ),
    rejectionCount,
    needsMore(count: number, attempt: number, added: number) {
      return !!requireRustCompute().daily_refill(count, attempt, added);
    },
    acceptsArtist(_name: string): boolean {
      return true;
    },
    accepts,
    select(candidates: Track[], known: Track[], preserve = 0): Track[] {
      const job = select(candidates, known, preserve);
      let step = job.next();
      while (!step.done) step = job.next();
      return step.value;
    },
    async selectAsync(
      candidates: Track[],
      known: Track[],
      preserve: number,
      yieldTurn: () => Promise<void>,
      reuseImmutableKnown = false,
    ): Promise<Track[]> {
      const job = select(candidates, known, preserve, reuseImmutableKnown);
      let step = job.next();
      while (!step.done) {
        await yieldTurn();
        step = job.next();
      }
      return step.value;
    },
  };
}

/** Collapse existing ID aliases and include a policy version to invalidate older daily caches. */
export function dailyDislikeKey(ids: Iterable<string>): string {
  return 'v3:' + JSON.stringify([...new Set([...ids].map(tasteTrackId).filter(Boolean))].sort());
}
