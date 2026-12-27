import { selectStyles } from './waveStyleSelection.ts';
import { type WaveModePlan } from './waveModePlan.ts';
import type { Track, WaveMood } from '../../../shared/types/index.ts';
import type { WaveMethod, WaveMethodScores } from '../../../shared/types/wavePolicy.ts';
import { allocateWaveArtistSearch } from './waveSearchPolicy.ts';
import { requireRustCompute } from '../../../shared/compute/rustCore.ts';
import {
  getWaveArtistNames,
  getWaveArtistKeys,
  matchesWaveArtist,
  normalizeWaveArtist,
} from '../../../shared/utils/waveIdentity.ts';
import { selectWaveMoodSeeds } from '../../../shared/utils/waveRecommendations.ts';
import { waveMoodScore, waveMusicProfile } from '../../../shared/utils/waveMusicProfile.ts';
import { mapConcurrentSettled, shuffled } from '../../../shared/utils/concurrentTasks.ts';
import type { WaveCatalog } from './waveCatalog.ts';
import type { WaveCandidatePool } from './waveCandidatePool.ts';

const SEARCH_CONCURRENCY = 3;
const MOOD_ARTIST_LIMIT = 5;
const EMPTY_MOOD_QUERY_LIMIT = 3;
function exploration(options: WaveMoodCandidates) {
  return (
    options.plan?.additional ??
    selectStyles(
      options.mood,
      options.libraryGenres ?? [],
      options.seeds,
      [],
      options.exposedTracks,
    ).ordered
  );
}

export interface WaveMoodCandidates {
  mood: WaveMood;
  plan?: WaveModePlan;
  seeds: Track[];
  artists: string[];
  hasTaste: boolean;
  exposedTracks?: readonly Track[];
  libraryGenres?: readonly string[];
  pool: WaveCandidatePool;
  catalog: WaveCatalog;
  rotate: (artists: string[]) => string[];
  searchAttempt?: number;
  searchHasMore?: boolean;
  methodScores?: WaveMethodScores;
  movedSearchSlot?: boolean;
}

type ArtistReplies = Awaited<ReturnType<typeof fetchArtists>>;

async function searchCatalog(
  options: WaveMoodCandidates,
  kind: 'both' | 'fallback' | 'youtube' | 'soundcloud',
  query: string,
  base: number,
  artist = query,
) {
  const limit = artistSearchLimit(options, artist, base);
  const reply = await options.catalog[kind](query, limit);
  const sources = new Map<string, number>();
  for (const track of reply.data || [])
    sources.set(track.source || '', (sources.get(track.source || '') || 0) + 1);
  if ([...sources.values()].some((count) => count >= limit)) options.searchHasMore = true;
  return reply;
}

/** Look past familiar top hits as a personal catalog is gradually heard or offered. */
function artistSearchLimit(options: WaveMoodCandidates, artist: string, limit: number): number {
  const exposed = new Set(
    (options.exposedTracks || [])
      .filter((track) => matchesWaveArtist(track, artist))
      .map((track) => String(track.id)),
  ).size;
  return requireRustCompute().wave_search_limit(limit, exposed, options.searchAttempt || 0);
}

async function fetchArtists(options: WaveMoodCandidates, artists: string[], limit: number) {
  return mapConcurrentSettled(
    artists,
    (artist) =>
      Promise.allSettled([
        searchCatalog(options, 'soundcloud', artist, limit),
        searchCatalog(options, 'youtube', artist, limit),
      ]),
    SEARCH_CONCURRENCY,
  );
}

/** Keep per-provider song limits and provider order independently of response timing. */
function acceptArtistReplies(
  options: WaveMoodCandidates,
  artists: string[],
  replies: ArtistReplies,
  limit: number,
  method: WaveMethod = 'artist',
): void {
  replies.forEach((reply, index) => {
    if (reply.status !== 'fulfilled') return;
    for (const provider of reply.value) {
      if (provider.status === 'fulfilled')
        options.pool.addRanked(provider.value.data || [], limit, artists[index], method);
    }
  });
}

async function searchArtists(
  options: WaveMoodCandidates,
  artists: string[],
  requested: number,
  accepted: number,
): Promise<void> {
  acceptArtistReplies(options, artists, await fetchArtists(options, artists, requested), accepted);
}

async function searchCombinedArtists(
  options: WaveMoodCandidates,
  artists: string[],
  qualify: boolean,
): Promise<string[]> {
  const replies = await mapConcurrentSettled(
    artists,
    (artist) =>
      searchCatalog(
        options,
        'both',
        qualify ? artist + (options.mood === 'energy' ? ' energetic' : ' chill') : artist,
        10,
        artist,
      ),
    SEARCH_CONCURRENCY,
  );
  const missing: string[] = [];
  const score = (track: Track) => waveMoodScore(waveMusicProfile(track), options.mood);
  replies.forEach((reply, index) => {
    const artist = artists[index];
    const eligible =
      reply.status === 'fulfilled'
        ? (reply.value.data || []).filter((track) => score(track) >= 0)
        : [];
    if (qualify) options.plan?.target(eligible.filter((track) => matchesWaveArtist(track, artist)));
    if (!options.pool.addRanked(eligible, 3, artist, 'artist', score)) missing.push(artist);
  });
  return missing;
}

async function similarNames(
  options: WaveMoodCandidates,
  artists: string[],
  limit: number,
  isKnown: (name: string) => boolean,
): Promise<string[]> {
  const replies = await Promise.allSettled(
    artists.map(async (artist) => {
      try {
        return ((await options.catalog.similar(artist, limit)) || [])
          .map((item) => item.name)
          .filter(Boolean);
      } catch {
        return [];
      }
    }),
  );
  const names: string[] = [];
  for (const reply of replies) {
    if (reply.status !== 'fulfilled') continue;
    for (const name of reply.value) if (!isKnown(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

async function fillMix(options: WaveMoodCandidates): Promise<void> {
  if (options.hasTaste) {
    const artists = options.rotate(options.artists);
    if (options.mood === 'favorites') return searchArtists(options, artists.slice(0, 7), 10, 3);
    const styles = new Map<string, Set<string>>();
    for (const seed of options.seeds) {
      for (const artist of getWaveArtistKeys(seed)) {
        const previous = styles.get(artist) || new Set<string>();
        for (const style of waveMusicProfile(seed).styles) previous.add(style);
        styles.set(artist, previous);
      }
    }
    const represented = new Set<string>();
    const varied = artists.filter((artist) => {
      const genres = [...(styles.get(normalizeWaveArtist(artist)) || [])];
      if (!genres.some((genre) => !represented.has(genre))) return false;
      genres.forEach((genre) => represented.add(genre));
      return true;
    });
    return searchArtists(options, [...new Set([...varied, ...artists])].slice(0, 7), 10, 3);
  }
  const replies = await Promise.allSettled(
    exploration(options)
      .slice(0, 4)
      .map((query) => searchCatalog(options, 'fallback', query, 10)),
  );
  for (const reply of replies)
    if (reply.status === 'fulfilled') options.pool.addAll(reply.value.data || []);
}

export async function searchMoodArtists(options: WaveMoodCandidates) {
  // With no classified library, include a familiar artist alongside general genre searches.
  if (!options.plan?.unclassified || !options.artists.length) return;
  await searchCombinedArtists(options, options.rotate(options.artists).slice(0, 1), true);
}

async function fillEnergyOrChill(options: WaveMoodCandidates): Promise<void> {
  const moodArtists = selectWaveMoodSeeds(options.seeds, options.mood).flatMap(getWaveArtistNames);
  const artists = options
    .rotate(moodArtists.length ? [...new Set(moodArtists)] : options.artists)
    .slice(0, MOOD_ARTIST_LIMIT);
  const score = (track: Track) => waveMoodScore(waveMusicProfile(track), options.mood);
  const enoughForOpening = () =>
    options.pool.count((track) =>
      options.plan?.directed
        ? options.plan.moodConfidence(options.plan.withMeasurement(track)) === 2
        : track.waveMetadataScope !== 'artist' && score(track) > 0,
    ) >= 5;
  const missing = await searchCombinedArtists(options, artists, true);
  let reserve = MOOD_ARTIST_LIMIT;
  if (!options.searchAttempt && !enoughForOpening()) {
    const genres = [...new Set(options.libraryGenres || [])]
      .filter((genre) => waveMoodScore(waveMusicProfile({ genre }), options.mood) > 0)
      .slice(0, EMPTY_MOOD_QUERY_LIMIT);
    const queries = (options.hasTaste ? genres : exploration(options)).slice(
      0,
      EMPTY_MOOD_QUERY_LIMIT,
    );
    const remaining = EMPTY_MOOD_QUERY_LIMIT - queries.length;
    const known = new Set(options.artists.map(normalizeWaveArtist));
    const nearby =
      options.hasTaste && remaining > 0
        ? await similarNames(options, artists.slice(0, remaining), remaining, (name) =>
            known.has(normalizeWaveArtist(name)),
          )
        : [];
    const replies = await mapConcurrentSettled(
      queries,
      (query) => searchCatalog(options, 'both', query, 8),
      SEARCH_CONCURRENCY,
    );
    replies.forEach((reply) => {
      if (reply.status === 'fulfilled') {
        const eligible = (reply.value.data || []).filter((track) => score(track) >= 0);
        options.plan?.target(eligible);
        options.pool.addRanked(eligible, 3, undefined, undefined, score);
      }
    });
    const alternatives = nearby.slice(0, remaining);
    await searchCombinedArtists(options, alternatives, true);
    reserve -= queries.length + alternatives.length;
  }
  if (!enoughForOpening()) {
    await searchCombinedArtists(options, missing.slice(0, reserve), false);
  }
}

async function fillDiscover(options: WaveMoodCandidates): Promise<void> {
  const known = new Set(options.artists.map(normalizeWaveArtist));
  const anchors = options.rotate(options.artists).slice(0, 5);
  const similar = await similarNames(options, anchors, 5, (name) =>
    known.has(normalizeWaveArtist(name)),
  );
  const targets = similar.length ? shuffled(similar).slice(0, 4) : anchors;
  const replies = await mapConcurrentSettled(
    targets,
    (artist) =>
      searchCatalog(options, 'both', similar.length ? artist : artist + ' similar', 12, artist),
    SEARCH_CONCURRENCY,
  );
  replies.forEach((reply, index) => {
    if (reply.status !== 'fulfilled') return;
    for (const track of reply.value.data || []) {
      if (similar.length && !matchesWaveArtist(track, targets[index])) continue;
      const artists = getWaveArtistKeys(track, options.artists);
      if (artists.length && !artists.some((artist) => known.has(artist)))
        options.pool.add(track, 'similar', targets[index]);
    }
  });
  if (!options.hasTaste) await fillDiscoverFallback(options);
}

export async function fillDiscoverFallback(options: WaveMoodCandidates): Promise<void> {
  const known = new Set(options.artists.map(normalizeWaveArtist));
  const newArtists = (track: Track) => {
    const artists = getWaveArtistKeys(track, options.artists);
    return artists.length > 0 && !artists.some((artist) => known.has(artist));
  };
  const distinct = new Set(
    options.pool
      .values()
      .filter(newArtists)
      .flatMap((track) => getWaveArtistKeys(track)),
  );
  if (distinct.size >= 8) return;
  const genres = [
    ...new Set([
      ...(options.libraryGenres || []),
      ...options.seeds.flatMap((track) => [...waveMusicProfile(track).styles]),
    ]),
  ];
  const queries = options.plan?.queries.length
    ? options.plan.queries
    : [...genres, ...exploration(options)].slice(0, 3);
  const fallback = await mapConcurrentSettled(
    queries,
    (query) => searchCatalog(options, 'fallback', query, 10),
    SEARCH_CONCURRENCY,
  );
  fallback.forEach((reply, index) => {
    if (reply.status === 'fulfilled') {
      const tracks = (reply.value.data || []).filter(newArtists);
      if (!options.hasTaste) options.pool.addAll(tracks);
      else
        options.pool.addRanked(tracks, 4, undefined, index < genres.length ? 'genre' : undefined);
    }
  });
}

async function fillArtistRadio(options: WaveMoodCandidates): Promise<void> {
  if (options.pool.size >= 20) return;
  const artists = options.rotate(options.artists).slice(0, 3);
  const replies = await Promise.allSettled(
    artists.map((artist) => searchCatalog(options, 'fallback', artist + ' radio', 8, artist)),
  );
  replies.forEach((reply, index) => {
    if (reply.status === 'fulfilled')
      options.pool.addRanked(reply.value.data || [], 3, artists[index], 'artist');
  });
}

async function fillFlow(options: WaveMoodCandidates): Promise<void> {
  if (!options.hasTaste) return fillEmptyWaveCandidates(options);
  const ordered = options.rotate(options.artists);
  const nearby = await similarNames(options, ordered.slice(0, 3), 4, (name) =>
    options.artists.some((known) => known.toLowerCase() === name.toLowerCase()),
  );
  const [artistLimit, similarLimit] = allocateWaveArtistSearch(
    options.searchAttempt ? undefined : options.methodScores,
    ordered.length,
    nearby.length,
  );
  options.movedSearchSlot ||= artistLimit !== Math.min(8, ordered.length);
  const artists = ordered.slice(0, artistLimit);
  const discovery = shuffled(nearby).slice(0, similarLimit);
  const [familiarReplies, discoveryReplies] = await Promise.all([
    fetchArtists(options, artists, 10),
    fetchArtists(options, discovery, 8),
  ]);
  acceptArtistReplies(options, artists, familiarReplies, 2);
  acceptArtistReplies(options, discovery, discoveryReplies, 2, 'similar');
  // Keep the existing fallback budget even when ordinary artist searches move one slot.
  await fillArtistRadio(options);
}

export async function fillEmptyWaveCandidates(
  options: WaveMoodCandidates,
  count = 6,
): Promise<void> {
  const queries = exploration(options).slice(0, count);
  const replies = await Promise.allSettled(
    queries.map((query) => searchCatalog(options, 'fallback', query, 8)),
  );
  replies.forEach((reply) => {
    if (reply.status === 'fulfilled')
      options.pool.addRanked(reply.value.data || [], 3, undefined, 'genre');
  });
}

export async function fillWaveMoodCandidates(options: WaveMoodCandidates): Promise<void> {
  if (options.mood === 'mix' || options.mood === 'favorites') return fillMix(options);
  if (options.mood === 'energy' || options.mood === 'chill') return fillEnergyOrChill(options);
  if (options.mood === 'discover') return fillDiscover(options);
  return fillFlow(options);
}
