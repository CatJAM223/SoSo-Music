import { libraryGenreAffinity } from '../../../shared/utils/libraryTaste.ts';
import { requireRustCompute } from '../../../shared/compute/rustCore.ts';
import { waveMusicProfile } from '../../../shared/utils/waveMusicProfile.ts';
import type { LibraryTasteService } from './libraryTaste.ts';
import type { Track, WaveBatchContext, WaveMood } from '../../../shared/types/index.ts';
import { WaveRequestScheduler } from '../../../shared/services/waveRequestScheduler.ts';
import { gatherWaveDiscovery } from '../../../shared/services/waveDiscovery.ts';
import { waveMemoryTrack } from '../../../shared/services/waveMemory.ts';
import { matchesWaveSource } from '../../../shared/services/waveSource.ts';
import { matchesImportedRecording } from '../../../shared/utils/recordingIdentity.ts';
import { identifyCatalogTracks } from './recordingCatalog.ts';
import { mapConcurrentSettled, shuffled } from '../../../shared/utils/concurrentTasks.ts';
import { waveTasteArtistWeights } from '../../../shared/utils/waveTaste.ts';
import {
  selectWaveMoodSeeds,
  waveQueueContext,
} from '../../../shared/utils/waveRecommendations.ts';
import {
  createWaveShowMatcher,
  getWaveArtistNamesBatch,
  readWaveArtistKeys,
  hasHiddenWaveArtist,
} from '../../../shared/utils/waveIdentity.ts';
import {
  spreadWaveSeedArtists,
  isWaveGarbageRemix,
  isWaveMixOrPodcast,
  matchesDislikedWaveTrack,
  sequenceWaveTracks,
  type DislikedWaveTrack,
} from '../../../shared/utils/waveQueue.ts';
import { WaveCandidatePool } from './waveCandidatePool.ts';
import { createWaveCatalog } from './waveCatalog.ts';
import { waveModePlan } from './waveModePlan.ts';
import { selectMoodRecordings } from './waveMoodSelection.ts';
import { includeWaveGenreDiscovery, searchWaveGenres } from './waveGenreDiscovery.ts';
import {
  fillWaveMoodCandidates,
  searchMoodArtists,
  fillEmptyWaveCandidates,
  fillDiscoverFallback,
  type WaveMoodCandidates,
} from './waveMoodCandidates.ts';

export type { WaveMood } from '../../../shared/types/index.ts';
const SESSION_TTL_MS = 10 * 60 * 1000;
const OFFERED_LIMIT = 80;
const RELATED_ANCHOR_LIMIT = 24;
const BATCH_SIZE = 25;
const waveRequests = new WaveRequestScheduler();
interface SessionPrint {
  track: Track;
  at: number;
}

function familiarArtistNames(
  seeds: readonly Track[],
  followed: readonly { name: string }[],
): string[] {
  const names = getWaveArtistNamesBatch([
    ...seeds,
    ...followed.map(({ name }) => ({ artist: name })),
  ]).flat();
  const unique = new Map<string, string>();
  for (const name of names)
    if (!unique.has(name.toLowerCase())) unique.set(name.toLowerCase(), name);
  return [...unique.values()];
}

export class WaveEngine {
  private static tasteProvider?: LibraryTasteService;
  public static setTasteProvider(provider?: LibraryTasteService): void {
    this.tasteProvider = provider;
  }
  private static sessionPrints: SessionPrint[] = [];
  private static relatedAnchorIds: string[] = [];
  public static readonly mapConcurrent = mapConcurrentSettled;
  public static readonly isMixOrPodcast = isWaveMixOrPodcast;
  public static readonly isGarbageRemix = isWaveGarbageRemix;

  private static pruneSessionPrints(): void {
    const oldest = Date.now() - SESSION_TTL_MS;
    this.sessionPrints = this.sessionPrints
      .filter((entry) => entry.at >= oldest)
      .slice(-OFFERED_LIMIT);
  }

  private static includeLikes(options: WaveMoodCandidates): void {
    const plan = options.plan;
    if (!plan && !['default', 'mix', 'favorites'].includes(options.mood)) return;
    const selectedArtists = new Set<string>();
    let included = 0;
    const saved = plan?.personal ?? options.seeds.filter((seed) => seed.waveSeedWeight === 2);
    const candidates = shuffled(plan?.directed ? saved.map(plan.withMeasurement) : saved).filter(
      (track) => !plan?.directed || plan.matches(waveMusicProfile(track).energy),
    );
    const credits = readWaveArtistKeys(candidates, options.artists);
    for (const [index, track] of candidates.entries()) {
      const artists = credits[index];
      if (artists.some((artist) => selectedArtists.has(artist))) continue;
      if (
        options.pool.add(
          { ...track, artist: { ...track.artist }, album: { ...track.album } },
          track.waveSeedWeight === 2 ? 'liked' : undefined,
          String(track.id),
        )
      ) {
        artists.forEach((artist) => selectedArtists.add(artist));
        included++;
      }
      if (!plan && included >= (options.mood === 'favorites' ? 8 : 4)) break;
    }
  }

  private static async includeRelated(
    options: WaveMoodCandidates,
    context: WaveBatchContext,
    remember: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!options.hasTaste) return;
    const matchingSource = options.seeds.filter((track) =>
      matchesWaveSource(track, context.source),
    );
    if (options.mood === 'favorites') return;
    const discover = options.mood === 'discover' || (options.mood === 'mix' && !!options.plan);
    const radioSeeds = selectWaveMoodSeeds(matchingSource, options.mood);
    const result = await gatherWaveDiscovery(radioSeeds, context, {
      familiarArtists: options.artists,
      allowExpansion: discover && !context.opening,
      perRadio: discover ? 6 : options.plan ? 5 : 3,
      maxRadioPosition:
        discover || context.recentTracks?.length || context.offeredTracks?.length ? 20 : 5,
      recentAnchorIds: remember ? this.relatedAnchorIds : [],
      related: options.catalog.related,
      accept: (track, anchor) => options.pool.add(track, 'radio', String(anchor.id)),
    });
    signal?.throwIfAborted();
    if (remember)
      this.relatedAnchorIds = [...this.relatedAnchorIds, ...result.usedAnchors].slice(
        -RELATED_ANCHOR_LIMIT,
      );
  }

  private static async fillCandidates(
    options: WaveMoodCandidates,
    remember: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await fillWaveMoodCandidates(options);
    } catch (error) {
      signal?.throwIfAborted();
      console.error('[WaveEngine] Error generating wave batch:', error);
    }
    if (options.pool.size || options.hasTaste || !remember || signal?.aborted) return;
    try {
      await fillEmptyWaveCandidates(options);
    } catch (error) {
      console.debug('[WaveEngine] Emergency fallback error:', error);
    }
  }

  private static rankBatch(
    options: WaveMoodCandidates,
    context: WaveBatchContext,
    offeredTracks: Track[],
    remember: boolean,
    candidates: Track[] = options.pool.values(),
    limit = BATCH_SIZE,
  ): Track[] {
    const seeds = options.seeds;
    const genres = context.mixSeedId ? undefined : this.tasteProvider?.report().genres;
    const rankingContext = {
      ...context,
      offeredTracks,
      positiveTracks: context.positiveTracks,
      skippedTracks: context.skippedTracks,
    };
    const spreadArtists = !!options.plan && limit === BATCH_SIZE;
    let result = sequenceWaveTracks(
      candidates,
      options.mood,
      options.artists,
      spreadArtists ? limit + 10 : limit,
      {
        ...waveQueueContext(rankingContext),
        tasteTracks: context.tasteTracks || seeds,
        libraryGenres: genres,
      },
      true,
    );
    if (spreadArtists) {
      // Include the end of the last offer. A featured artist counts as well.
      // Keep short catalogues intact when no meaningful substitute exists.
      const previous = offeredTracks.slice(-5);
      const credits = readWaveArtistKeys([...previous, ...result], options.artists);
      const variety = new Set(credits.slice(previous.length).flat()).size;
      if (variety >= 8 && result.length >= 10) {
        const counts = new Map<string, number>();
        const count = (keys: string[]) => {
          for (const key of keys) counts.set(key, 1 + (counts.get(key) ?? 0));
        };
        credits.slice(0, previous.length).forEach(count);
        const cap = Math.max(
          2,
          Math.ceil(Math.min(result.length, limit) / (variety >= 16 ? 9 : 7)),
        );
        const varied = result.filter((_, index) => {
          const keys = credits[previous.length + index];
          if (keys.some((key) => (counts.get(key) ?? 0) >= cap)) return false;
          count(keys);
          return true;
        });
        if (varied.length >= 8) result = varied;
      }
      result = result.slice(0, limit);
    }
    if (remember) {
      for (const track of result) {
        const metadata = waveMemoryTrack(track);
        if (metadata)
          this.sessionPrints.push({
            track: metadata,
            at: Date.now(),
          });
      }
      this.pruneSessionPrints();
    }
    return genres
      ? result.map((track) => ({
          ...track,
          waveGenreScore: libraryGenreAffinity(waveMusicProfile(track).styles, genres),
        }))
      : result;
  }

  public static async getWaveBatch(
    mood: WaveMood = 'default',
    seedTracks: Track[] = [],
    excludeIds: (string | number)[] = [],
    followedArtists: { id?: string | number; name: string }[] = [],
    dislikedTracks: DislikedWaveTrack[] = [],
    context: WaveBatchContext = {},
    rememberSession = true,
    signal?: AbortSignal,
    dailyShowHistory?: Track[],
    excludeTrack?: (track: Track) => boolean,
  ): Promise<Track[]> {
    const request = waveRequests.createBatch(signal);
    try {
      signal?.throwIfAborted();
      if (rememberSession) this.pruneSessionPrints();
      if (this.tasteProvider) {
        seedTracks = this.tasteProvider.enrichCached(seedTracks);
        context = {
          ...context,
          positiveTracks: this.tasteProvider.enrichCached(context.positiveTracks || []),
          skippedTracks: this.tasteProvider.enrichCached(context.skippedTracks || []),
          learnedTracks: this.tasteProvider.enrichCached(context.learnedTracks || []),
        };
      }
      const catalog = createWaveCatalog(request, context.source);
      let mixSeed = seedTracks.find((track) => String(track.id) === context.mixSeedId);
      if (context.mixSeedId && !mixSeed) return [];
      if (mixSeed) {
        if (!matchesWaveSource(mixSeed, context.source)) {
          // Radio IDs are provider-specific. Never substitute an unrelated search hit.
          const original = mixSeed;
          const reply = await catalog.both(original.artist.name + ' ' + original.title, 8);
          signal?.throwIfAborted();
          mixSeed = reply.data.find(
            (track) =>
              !track.playbackUnavailable &&
              matchesWaveSource(track, context.source) &&
              matchesImportedRecording(original, track) &&
              !excludeTrack?.(track) &&
              !dislikedTracks.some((row) => matchesDislikedWaveTrack(track, row)) &&
              !hasHiddenWaveArtist(track, context.hiddenArtistKeys ?? []),
          );
          if (!mixSeed) return [];
        }
        seedTracks = [mixSeed];
        followedArtists = [];
        context = {
          ...context,
          mixSeedId: String(mixSeed.id),
          tasteTracks: [mixSeed],
          positiveTracks: [mixSeed],
          learnedTracks: [],
          discoveryAdjustment: 0,
        };
      }
      const history = rememberSession ? this.sessionPrints : [];
      const artists = familiarArtistNames(seedTracks, followedArtists);
      const offered = [
        ...new Map(
          [
            ...(context.offeredTracks || []),
            ...history.slice(-OFFERED_LIMIT).map((entry) => entry.track),
          ].map((track) => [String(track.id), track]),
        ).values(),
      ].slice(-OFFERED_LIMIT);
      const pool = new WaveCandidatePool({
        mood,
        source: context.source,
        hiddenArtistKeys: context.hiddenArtistKeys,
        excluded: excludeIds,
        excludeTrack,
        disliked: dislikedTracks,
        familiarArtists: artists,
        heard: [...(context.recentTracks || []), ...(mixSeed ? [mixSeed] : [])],
        offered: dailyShowHistory || offered,
        oldestOffersFirst: true,
      });
      const exposedTracks = [
        ...new Map(
          [...(context.recentTracks || []), ...(dailyShowHistory || offered)].map((track) => [
            String(track.id),
            track,
          ]),
        ).values(),
      ];
      const weights = waveTasteArtistWeights(seedTracks);
      const library = mixSeed ? [] : this.tasteProvider?.report().genres || [];
      const names = library.filter((genre) => genre.share > 0).map((genre) => genre.name);
      const plan =
        !mixSeed && !dailyShowHistory && context.novelty && mood !== 'favorites'
          ? waveModePlan(
              mood,
              names,
              seedTracks,
              artists,
              context.measuredEnergy,
              context.styleBias,
              exposedTracks,
            )
          : undefined;
      const options: WaveMoodCandidates = {
        mood,
        seeds: seedTracks,
        artists,
        pool,
        exposedTracks,
        libraryGenres: names,
        plan,
        hasTaste: artists.length > 0 || seedTracks.length > 0,
        methodScores: context.novelty ? context.methodScores : undefined,
        catalog,
        rotate: (names) =>
          spreadWaveSeedArtists(
            shuffled(names),
            readWaveArtistKeys(exposedTracks, artists),
            weights,
          ),
      };
      // A full pool of yesterday's suggestions still needs a deeper catalogue search.
      const previous =
        !dailyShowHistory && offered.length ? createWaveShowMatcher(offered, artists) : undefined;
      const freshCount = () =>
        plan?.directed
          ? pool.count(
              (track) =>
                (plan.moodConfidence(plan.withMeasurement(track)) === 2 ||
                  plan.reserve(plan.withMeasurement(track))) &&
                (!previous || previous(track, undefined, true) < 0),
            )
          : previous
            ? pool.count((track) => previous(track, undefined, true) < 0)
            : pool.size;
      let quick = false;
      let openingCandidates: Track[] | undefined;
      if (mixSeed) {
        const { usedAnchors } = await gatherWaveDiscovery(
          [mixSeed],
          { ...context, offeredTracks: offered },
          {
            familiarArtists: [],
            perRadio: 12,
            recentAnchorIds: rememberSession ? this.relatedAnchorIds : [],
            expandFromRadio: (track) =>
              !track.playbackUnavailable &&
              !hasHiddenWaveArtist(track, context.hiddenArtistKeys ?? []) &&
              !dislikedTracks.some((disliked) => matchesDislikedWaveTrack(track, disliked)),
            related: options.catalog.related,
            accept: (track, anchor) => pool.add(track, 'radio', String(anchor.id)),
          },
        );
        signal?.throwIfAborted();
        if (rememberSession)
          this.relatedAnchorIds = [...this.relatedAnchorIds, ...usedAnchors].slice(
            -RELATED_ANCHOR_LIMIT,
          );
      } else {
        this.includeLikes(options);
        const opening = context.opening && plan;
        if (opening) {
          await Promise.all([
            searchWaveGenres(options, signal),
            plan.directed
              ? searchMoodArtists(options)
              : options.hasTaste
                ? this.includeRelated(options, context, rememberSession, signal)
                : mood === 'default'
                  ? fillEmptyWaveCandidates(options, 3)
                  : this.fillCandidates(options, rememberSession, signal),
          ]);
          signal?.throwIfAborted();
          if (plan.directed) {
            const rows = pool.values();
            const cached = this.tasteProvider?.enrichCached(rows) ?? rows;
            const selected = await selectMoodRecordings(cached, plan, undefined, signal);
            const ids = new Set(selected.map((track) => track.id));
            quick =
              pool.count(
                (track) => ids.has(track.id) && (!previous || previous(track, undefined, true) < 0),
              ) >= 5;
            if (quick) openingCandidates = selected;
          } else quick = freshCount() >= 5 && pool.count((t) => plan.group(t) !== 'library') >= 3;
        }
        if (!quick) {
          await Promise.all([
            (async () => {
              if (!opening || plan?.directed)
                await this.includeRelated(options, context, rememberSession, signal);
              await this.fillCandidates(options, rememberSession, signal);
            })(),
            opening ? undefined : searchWaveGenres(options, signal),
            includeWaveGenreDiscovery(options, library, context.recentTracks, signal),
          ]);
          if (
            plan?.directed &&
            plan.queries.length &&
            pool.count((track) => plan.group(plan.withMeasurement(track)) === 'same') < 5
          )
            await searchWaveGenres(options, signal, true);
        }
      }
      for (
        let attempt = 0;
        !quick &&
        options.searchHasMore &&
        requireRustCompute().wave_search_retry(freshCount(), attempt);
        attempt++
      ) {
        signal?.throwIfAborted();
        options.searchAttempt = attempt + 1;
        options.searchHasMore = false;
        await this.fillCandidates(options, rememberSession, signal);
      }
      if (!quick && !mixSeed && mood === 'discover' && options.hasTaste) {
        signal?.throwIfAborted();
        await fillDiscoverFallback(options);
      }
      signal?.throwIfAborted();
      let candidates = openingCandidates ?? pool.values();
      if (!openingCandidates && this.tasteProvider) {
        // A slot swap may surface uncached artists; keep it within the original network budget.
        candidates =
          quick || options.movedSearchSlot
            ? this.tasteProvider.enrichCached(candidates)
            : await this.tasteProvider.enrichCandidates(candidates, signal);
      }
      signal?.throwIfAborted();
      if (dailyShowHistory) candidates = identifyCatalogTracks(candidates);
      else if (!plan && previous && candidates.length > BATCH_SIZE) {
        const fresh = candidates.filter((track) => previous(track, undefined, true) < 0);
        if (fresh.length >= BATCH_SIZE) candidates = fresh;
      }
      if (plan?.directed && !openingCandidates) {
        candidates = await selectMoodRecordings(candidates, plan, this.tasteProvider, signal);
      }
      if (plan) {
        candidates = candidates.map((track) => ({ ...track, waveModeGroup: plan.group(track) }));
      }
      return this.rankBatch(
        options,
        context,
        offered,
        rememberSession,
        candidates,
        dailyShowHistory ? candidates.length : quick ? 5 : BATCH_SIZE,
      );
    } finally {
      request.dispose();
    }
  }
}
