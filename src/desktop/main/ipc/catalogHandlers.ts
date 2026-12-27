import type { DesktopCommandRegistry } from './desktopCommand.ts';
import type { LibraryServiceReader } from '../db';
import type { Track, MusicSource, StreamResolveOptions } from '../../../shared/types';
import { isChartRegion } from '../../../shared/utils/chartRegions';
import { validateWaveContext } from './waveInput';
import { readWaveMethodScores, readWaveNovelty } from '../../../shared/types/wavePolicy';
import { attributeWaveBatch, readWaveRecommendation } from '../../../shared/services/waveQuality';
import { createDailyDislikePolicy } from '../../../shared/utils/dailyDislikes';
import { DAILY_HISTORY_LIMIT, orderDailyRepeats } from '../../../shared/utils/dailyRecommendations';
import { createTasteTrackExclusionMatcher } from '../../../shared/utils/tastePolicy';
import { recordingKey } from '../../../shared/types/musicDomain';
import { waveMemoryTrack } from '../../../shared/services/waveMemory';
import { normalizeWaveSeed } from '../../../shared/utils/waveRecommendations';
import { MusicAggregatorService } from '../services/musicAggregator';
import { StreamRequestRegistry } from '../services/streamRequestRegistry';
import { sharedStreamResolver } from '../services/sharedStreamResolver';
import { identifyCatalogTracks } from '../services/recordingCatalog';
import { YouTubeMusicService } from '../services/youtubeMusic';
import { PlaybackLogger } from '../services/playbackLogger';
import { WaveEngine } from '../services/waveEngine';
import { waveTasteSnapshot } from '../services/waveTasteSnapshot.ts';
import type { LibraryTasteService } from '../services/libraryTaste.ts';
import { registerSearchHandlers } from './searchHandlers';

export function registerCatalogHandlers(
  ipcMain: DesktopCommandRegistry,
  dbManager: LibraryServiceReader,
  taste?: LibraryTasteService,
) {
  const catalogTaste = (enrich = false) => {
    const { waveSeeds, artists, disliked } = waveTasteSnapshot(dbManager);
    return {
      seeds: enrich && taste ? taste.enrichCached(waveSeeds) : waveSeeds,
      artists: artists.map((a) => a.name),
      disliked: new Set(disliked.map(String)),
    };
  };
  const streamRequestRegistry = new StreamRequestRegistry();
  // Multi-Source Music API handlers (SoundCloud + YouTube Music / Source-filtered)
  registerSearchHandlers(ipcMain, MusicAggregatorService);
  ipcMain.handle('music:getCharts', async (_event, region: unknown = 'GLOBAL') => {
    if (!isChartRegion(region)) throw new Error('Unknown chart region');
    return await MusicAggregatorService.getCharts(region);
  });

  ipcMain.handle('music:getGenres', async () => {
    return await MusicAggregatorService.getGenres();
  });

  ipcMain.handle(
    'music:getGenreTracks',
    async (_event, genreId: number | string, source?: MusicSource) => {
      return await MusicAggregatorService.getGenreTracks(genreId, source, catalogTaste(true));
    },
  );

  ipcMain.handle('music:getAutocomplete', async (_event, query: unknown, source: unknown) => {
    if (typeof query !== 'string' || !query.trim() || query.length > 500) return [];
    const suggestions = await MusicAggregatorService.getAutocomplete(
      query.trim(),
      source === 'youtube' || source === 'soundcloud' ? source : 'all',
      catalogTaste(),
    );
    return suggestions.map((item) =>
      item.track ? { ...item, track: identifyCatalogTracks([item.track])[0] } : item,
    );
  });

  ipcMain.handle(
    'music:getOfficialVideoClip',
    async (_event, artist: string, title: string, apiKey?: string) => {
      if (!artist || !title) return null;
      return await MusicAggregatorService.getOfficialVideoClip(artist, title, apiKey);
    },
  );

  ipcMain.handle(
    'music:getVideoStream',
    async (_event, videoId: string, options?: { forceRefresh?: boolean }) => {
      if (typeof videoId !== 'string' || !/^(?:yt_)?[a-zA-Z0-9_-]{11}$/.test(videoId)) return '';
      return await YouTubeMusicService.resolveDirectVideoStream(
        videoId,
        false,
        options?.forceRefresh === true,
      );
    },
  );

  ipcMain.handle(
    'music:getArtist',
    async (_event, idOrName: string | number, artistName?: string, artistSource?: string) => {
      return await MusicAggregatorService.getArtist(idOrName, artistName, artistSource);
    },
  );

  ipcMain.handle(
    'music:getArtistAllTracks',
    async (_event, idOrName: string | number, artistName?: string, artistSource?: string) => {
      return await MusicAggregatorService.getArtistAllTracks(idOrName, artistName, artistSource);
    },
  );

  ipcMain.handle(
    'music:getAlbumTracks',
    async (_event, albumId?: string | number, albumTitle?: string, artistName?: string) => {
      return await MusicAggregatorService.getAlbumTracks(albumId, albumTitle, artistName);
    },
  );

  ipcMain.handle(
    'music:getRecommendedTracks',
    async (
      _event,
      previousIds: unknown,
      previousTracks: unknown,
      requestOptions?: {
        source?: unknown;
        retainedTracks?: unknown;
        novelty?: unknown;
        methodScores?: unknown;
        tasteRevision?: unknown;
      },
    ) => {
      const source =
        requestOptions?.source === 'youtube' || requestOptions?.source === 'soundcloud'
          ? requestOptions.source
          : 'all';
      const adaptive =
        requestOptions?.novelty === undefined
          ? undefined
          : {
              novelty: requestOptions.novelty,
              methodScores: requestOptions.methodScores,
            };
      if (adaptive) validateWaveContext(adaptive);
      const novelty = readWaveNovelty(adaptive?.novelty);
      const tastePolicy = dbManager.getTastePolicy();
      const revision = novelty ? tastePolicy.revision : undefined;
      const tasteExcluded = createTasteTrackExclusionMatcher(tastePolicy);
      const dislikedTracks = dbManager.getDislikedWaveTracks();
      const dailyPolicy = createDailyDislikePolicy(dislikedTracks);
      const dislikedIds = dbManager.getDislikedTrackIds();
      const disliked = new Set(dislikedIds.map(String));
      const normalize = (rows: readonly unknown[]) =>
        rows
          .map(normalizeWaveSeed)
          .filter((track): track is Track =>
            Boolean(track && !disliked.has(String(track.id)) && dailyPolicy.accepts(track)),
          );
      const savedLikes = dbManager.getLikedTracks();
      const tasteLiked = new Set(
        dbManager.getTasteLikedTracks(savedLikes).map((row) => String(row.deezer_id || row.id)),
      );
      const allLikes: Track[] = [];
      const likes: Track[] = [];
      for (const row of savedLikes) {
        const track = normalizeWaveSeed(row);
        if (!track || disliked.has(String(track.id)) || !dailyPolicy.accepts(track)) continue;
        allLikes.push(track);
        if (tasteLiked.has(String(track.id))) likes.push(track);
      }
      const seeds = [
        ...new Map(
          [...likes, ...normalize(dbManager.getWaveTasteTracks(30))].map((track) => [
            String(track.id),
            track,
          ]),
        ).values(),
      ];
      const artists = [
        ...dbManager.getFollowedArtists(),
        ...dbManager.getScrobbledTopArtists(15).filter((artist) => artist.score > 0),
      ].filter((artist) => dailyPolicy.acceptsArtist(artist.name));
      if (!seeds.length && !artists.length) return [];
      const recent = normalize(
        dbManager.getListeningHistory(40, true).map((row) => ({ ...row, id: row.track_id })),
      );
      const playlistTracks = dbManager
        .getPlaylistRecommendationTracks()
        .map(normalizeWaveSeed)
        .filter((track): track is Track => track !== null);
      const playlistRecordings = new Set(playlistTracks.map(recordingKey));
      const candidateAllowed = (track: Track) =>
        !tasteExcluded(track) && !playlistRecordings.has(recordingKey(track));
      const previous = Array.isArray(previousIds)
        ? previousIds
            .slice(-DAILY_HISTORY_LIMIT)
            .filter(
              (id) =>
                (typeof id === 'string' && id.length <= 128) ||
                (typeof id === 'number' && Number.isFinite(id)),
            )
        : [];
      const excluded = [
        ...dislikedIds,
        ...allLikes.map((track) => track.id),
        ...recent.map((track) => track.id),
        ...playlistTracks.map((track) => track.id),
        ...tastePolicy.exclusions.filter((rule) => rule.scope === 'track').map((rule) => rule.id),
      ];
      const previousSongs = Array.isArray(previousTracks)
        ? previousTracks
            .slice(-DAILY_HISTORY_LIMIT)
            .map(waveMemoryTrack)
            .filter((track): track is Track => track !== null)
        : [];
      const selectionExclusions = [...allLikes, ...recent, ...playlistTracks];
      const previousSet = new Set(
        [...previous, ...previousSongs.map((track) => track.id)].map(String),
      );
      const adaptiveOptions = novelty
        ? {
            novelty,
            methodScores:
              requestOptions?.tasteRevision === revision
                ? readWaveMethodScores(adaptive?.methodScores)
                : undefined,
            tasteTracks: [
              ...likes.slice(0, 24).map((track) => ({ ...track, waveSeedWeight: 2 })),
              ...seeds.slice(0, 30),
            ],
          }
        : {};
      const retained = normalize(
        Array.isArray(requestOptions?.retainedTracks)
          ? requestOptions.retainedTracks.slice(0, 5)
          : [],
      )
        .filter(candidateAllowed)
        .filter((track) => source === 'all' || track.source === source)
        .map((track) => ({
          ...track,
          waveRecommendation: track.waveRecommendation
            ? readWaveRecommendation(track.waveRecommendation)
            : undefined,
        }));
      const select = (candidates: Track[], known: Track[], preserve: number) =>
        dailyPolicy.selectAsync(
          candidates.filter(candidateAllowed),
          known,
          preserve,
          () => new Promise<void>((resolve) => setImmediate(resolve)),
          true, // The same exclusion list is used for all refills in this request.
        );
      const kept = await select(retained, selectionExclusions, retained.length);
      const candidates: Track[] = [];
      let selected = kept;
      const fetchBatch = async (fresh: boolean) =>
        identifyCatalogTracks(
          await WaveEngine.getWaveBatch(
            'default',
            seeds,
            [
              ...excluded,
              ...(fresh ? previousSet : []),
              ...kept.map((track) => track.id),
              ...candidates.map((track) => track.id),
            ],
            artists,
            dislikedTracks,
            {
              source,
              ...adaptiveOptions,
              offeredTracks: kept,
              recentTracks: fresh ? [...recent, ...previousSongs] : recent,
              artistFeedback: dailyPolicy.artistFeedback,
            },
            false,
            undefined,
            fresh ? undefined : previousSongs,
          ),
        );
      const selectFresh = (tracks: Track[]) =>
        select(
          [
            ...kept,
            ...orderDailyRepeats(
              tracks.filter((track) => !previousSet.has(String(track.id))),
              previousSongs,
              true,
            ),
          ],
          selectionExclusions,
          kept.length,
        );
      let added = 1;
      for (let attempt = 0; dailyPolicy.needsMore(selected.length, attempt, added); attempt++) {
        const batch = await fetchBatch(true);
        const ids = new Set(candidates.map((track) => String(track.id)));
        const extra = batch.filter((track) => !ids.has(String(track.id)));
        added = extra.length;
        candidates.push(...extra);
        selected = await selectFresh(candidates);
      }
      if (selected.length < 5 && previousSongs.length) {
        const fallback = await fetchBatch(false);
        selected = await selectFresh([...candidates, ...fallback]);
        if (selected.length < 5) {
          const repeats = orderDailyRepeats(fallback, previousSongs);
          selected = await select([...selected, ...repeats], selectionExclusions, selected.length);
        }
      }
      if (!novelty || revision === undefined) return selected;
      return attributeWaveBatch(
        selected,
        'default',
        artists.map((artist) => artist.name),
        (event) => {
          PlaybackLogger.info('[Wave:Quality]', event);
        },
        undefined,
        {
          source,
          revision,
          surface: 'daily',
        },
      );
    },
  );

  ipcMain.handle('music:cancelStreamResolve', (event, requestId: unknown) => {
    streamRequestRegistry.cancel(event.sender, requestId);
  });
  ipcMain.handle(
    'music:getFullStreamUrl',
    async (event, track: Track, options?: StreamResolveOptions, requestId?: unknown) => {
      if (!track || typeof track !== 'object') return null;
      const request = streamRequestRegistry.begin(event.sender, requestId);
      try {
        const url = await sharedStreamResolver.resolve(
          track,
          options || {},
          request.signal,
          (item, settings) => MusicAggregatorService.getFullStreamUrl(item, settings),
        );
        request.signal.throwIfAborted();
        if (url && (track.source === 'youtube' || String(track.id).startsWith('yt_'))) {
          const gainDb = YouTubeMusicService.getRecordingGain(String(track.id));
          if (gainDb !== undefined && !event.sender.isDestroyed())
            event.sender.send('music:trackLoudness', { trackId: track.id, gainDb });
        }
        return url;
      } finally {
        request.finish();
      }
    },
  );
}
