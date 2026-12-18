import { fetchSoundCloudArtist, fetchSoundCloudDiscography } from './soundcloudArtistCatalog.ts';
import type {
  SoundCloudPage,
  SoundCloudTrack,
  SoundCloudPlaylist,
  SoundCloudUser,
  SoundCloudTranscoding,
} from '../../../shared/types/soundcloud.ts';
import { recordResolvedAlias } from './recordingCatalog.ts';
import {
  assertStreamResolveActive,
  currentStreamResolveSignal,
  streamWait,
  streamShared,
} from './streamResolveContext.ts';
import {
  isSoundCloudRestrictedTrack,
  isFullSoundCloudTranscoding,
  isSoundCloudPreviewUrl,
} from '../../../shared/utils/soundcloudPlayback.ts';
import {
  createStreamResolveError,
  getStreamResolveFailure,
} from '../../../shared/utils/streamResolveError.ts';
import { matchesImportedRecording } from '../../../shared/utils/recordingIdentity.ts';
import type {
  Artist,
  ArtistDetails,
  AutocompleteSuggestion,
  Genre,
  StreamResolveOptions,
  Track,
} from '../../../shared/types/index.ts';
import { normalizeText } from '../../../shared/utils/artistParser.ts';
import { BoundedMap } from '../../../shared/utils/boundedCache.ts';
import { fixMojibake } from '../../../shared/utils/formatters.ts';
import { withSoundCloudClientId } from '../../../shared/utils/soundcloudUrl.ts';
import { SoundCloudTransport } from './soundcloudTransport.ts';
import { cleanDiscoveryTracks } from '../../../shared/utils/discoveryTracks.ts';
import {
  listGenres,
  getGenreSearchConfig,
  trackHasGenreTag,
} from '../../../shared/utils/genreSearch.ts';
import { isYouTubeAudioStreamUrl } from '../../../shared/utils/audioUrlValidator.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import {
  cleanSoundCloudPlaylistId,
  toSoundCloudHdCover,
  extractPlaylistCover,
  fetchSoundCloudPlaylistTrackDetails,
  hydrateSoundCloudPlaylistTracks,
  transformSCTracks,
} from '../../../shared/services/parsers/soundCloudParser.ts';

export class SoundCloudService {
  private static keyRequest: Promise<string> | null = null;
  private static genreChartRequests = new Map<string, Promise<Track[]>>();
  private static pendingStreams = new Map<string, Promise<string>>();
  private static unavailableStreams = new Map<string, number>();
  private static readonly MAX_CACHE_SIZE = 500;
  private static readonly cache = new BoundedMap<
    string,
    {
      value: { data: Track[]; total: number };
      expiresAt: number;
    }
  >(
    this.MAX_CACHE_SIZE,
    (entry) => entry.expiresAt,
    () => Date.now(),
  );

  private static scClientId = globalThis.process?.env.VITE_SC_CLIENT_ID || '';
  private static lastKeyFetch = 0;

  /**
   * Network fetcher for SoundCloud API endpoints
   */
  private static async fetchProviderJson<T>(
    endpoint: string,
    isRetry: boolean = false,
    retryTransient: boolean = false,
    signal?: AbortSignal,
    onStatus?: (status: number) => void,
    strict = retryTransient,
  ): Promise<T | null> {
    const currentEndpoint = this.scClientId
      ? withSoundCloudClientId(endpoint, this.scClientId)
      : endpoint;
    return SoundCloudTransport.fetchJson<T>(
      currentEndpoint,
      () => this.getSoundCloudKey(true),
      isRetry,
      retryTransient,
      strict,
      signal,
      onStatus,
    );
  }

  /**
   * Dynamically retrieves a fresh SoundCloud public Client ID from web assets
   */
  public static async getSoundCloudKey(forceRefresh: boolean = false): Promise<string> {
    if (!forceRefresh && this.scClientId && Date.now() - this.lastKeyFetch < 3600000)
      return this.scClientId;
    if (this.keyRequest) return this.keyRequest;
    const request = this.fetchSoundCloudKey(forceRefresh);
    this.keyRequest = request;
    try {
      return await request;
    } finally {
      if (this.keyRequest === request) this.keyRequest = null;
    }
  }

  private static async fetchSoundCloudKey(forceRefresh: boolean): Promise<string> {
    const now = Date.now();
    if (!forceRefresh && this.scClientId && now - this.lastKeyFetch < 3600000) {
      return this.scClientId;
    }
    // Keep the previous key until a replacement succeeds; parallel callers share the refresh.

    try {
      const pageRes = await SoundCloudTransport.fetch('https://soundcloud.com/discover', {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(3000),
      });
      if (!pageRes.ok) throw new Error(`Discover page returned status ${pageRes.status}`);
      const html = await pageRes.text();
      const scriptUrls = [
        ...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g),
      ].map((m) => m[1]);

      const controllers: AbortController[] = [];
      const jsPromises = scriptUrls.slice(-6).map(async (u) => {
        const controller = new AbortController();
        controllers.push(controller);
        const timer = setTimeout(() => controller.abort(), 2500);
        try {
          const jsRes = await SoundCloudTransport.fetch(u, { signal: controller.signal });
          if (!jsRes.ok) return null;
          const js = await jsRes.text();
          const match =
            js.match(/client_id:"([a-zA-Z0-9]{32})"/i) ||
            js.match(/client_id=([a-zA-Z0-9]{32})/i) ||
            js.match(/"client_id":"([a-zA-Z0-9]{32})"/i);
          return match ? match[1] : null;
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      });

      // One valid asset is enough; a slow unrelated bundle must not delay playback.
      let found: string | null;
      try {
        found = await new Promise<string | null>((resolve) => {
          let pending = jsPromises.length;
          if (!pending) {
            resolve(null);
            return;
          }
          jsPromises.forEach((request) =>
            request.then((key) => {
              if (key) resolve(key);
              if (--pending === 0) resolve(null);
            }),
          );
        });
      } finally {
        controllers.forEach((controller) => controller.abort());
      }
      if (found) {
        this.scClientId = found;
        this.lastKeyFetch = now;
        return this.scClientId;
      }
    } catch (e) {
      console.debug('[SoundCloudService] Failed to scrape public client_id:', e);
    }

    const envKey = globalThis.process?.env.VITE_SC_CLIENT_ID;
    if (envKey) {
      this.scClientId = envKey;
      this.lastKeyFetch = now;
      return this.scClientId;
    }

    this.lastKeyFetch = 0;
    return this.scClientId || '';
  }

  /**
   * Search tracks on SoundCloud
   */
  public static async search(
    query: string,
    limit: number = 30,
    signal?: AbortSignal,
  ): Promise<{ data: Track[]; total: number }> {
    assertStreamResolveActive();
    if (!query || !query.trim()) return { data: [], total: 0 };
    const cleanQ = query.trim();

    const cacheKey = `search:${cleanQ}:${limit}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached.value;

    signal?.throwIfAborted();
    try {
      const clientId = await streamShared(() => this.getSoundCloudKey());
      const url = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(cleanQ)}&client_id=${clientId}&limit=${limit}`;
      const json = await streamWait(
        this.fetchProviderJson<SoundCloudPage<SoundCloudTrack>>(
          url,
          false,
          false,
          signal,
          undefined,
          true,
        ),
      );
      // A failed request is not an authoritative empty catalog; allow the next search to recover.
      if (!Array.isArray(json?.collection)) throw createStreamResolveError('provider');

      const tracks = transformSCTracks(json.collection);
      const result = { data: tracks, total: json?.total_results || tracks.length };
      this.cache.set(cacheKey, { value: result, expiresAt: Date.now() + 60 * 60 * 1000 });
      return result;
    } catch (e) {
      assertStreamResolveActive();
      signal?.throwIfAborted();
      console.error('[SoundCloudService] Search error:', e);
      throw e;
    }
  }

  /** Read published genre playlists for SoundCloud genre browsing. */
  private static async getPublishedGenreChart(playlistSlug: string): Promise<Track[]> {
    const allowed = new Set(['hip-hop', 'electronic', 'pop', 'rock', 'r-b', 'folk']);
    if (!allowed.has(playlistSlug)) throw new Error('Unknown SoundCloud chart');
    const cacheKey = `published-chart:us:${playlistSlug}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached.value.data;
    const pending = this.genreChartRequests.get(playlistSlug);
    if (pending) return pending;
    const request = (async () => {
      const clientId = await this.getSoundCloudKey();
      const permalink = `https://soundcloud.com/music-charts-us/sets/${playlistSlug}`;
      const playlist = await this.fetchProviderJson<SoundCloudPlaylist>(
        `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(permalink)}&client_id=${clientId}`,
      );
      // A matching title alone cannot establish the provenance of a chart.
      const owner = playlist?.user;
      if (
        playlist?.kind !== 'playlist' ||
        String(owner?.id) !== '1319568996' ||
        owner?.permalink !== 'music-charts-us' ||
        !(owner?.verified || owner?.badges?.verified) ||
        playlist?.permalink !== playlistSlug ||
        !Array.isArray(playlist?.tracks)
      )
        throw new Error('SoundCloud chart is unavailable');
      const details = await fetchSoundCloudPlaylistTrackDetails(playlist.tracks, (ids) =>
        this.fetchProviderJson<SoundCloudTrack[]>(
          `https://api-v2.soundcloud.com/tracks?ids=${ids.join('%2C')}&client_id=${clientId}`,
        ),
      );
      // Hydrate in playlist order. A chart is not an album: preserve each song's own release.
      const tracks = hydrateSoundCloudPlaylistTracks(playlist.tracks, details);
      if (tracks.length) {
        this.cache.set(cacheKey, {
          value: { data: tracks, total: tracks.length },
          expiresAt: Date.now() + 5 * 60 * 1000,
        });
      }
      return tracks;
    })();
    this.genreChartRequests.set(playlistSlug, request);
    try {
      return await request;
    } finally {
      if (this.genreChartRequests.get(playlistSlug) === request)
        this.genreChartRequests.delete(playlistSlug);
    }
  }

  public static async getGenres(): Promise<{ data: Genre[] }> {
    return { data: listGenres() };
  }

  /**
   * Get tracks by genre with official SoundCloud genre charts and strict filtering
   */
  public static async getGenreTracks(
    genreId: number | string,
    limit: number = 30,
  ): Promise<{ data: Track[] }> {
    const config = getGenreSearchConfig(genreId);
    if (!config) return { data: [] };

    const chartTracks: Track[] = [];
    if (config.soundCloudChart) {
      try {
        const tracks = await this.getPublishedGenreChart(config.soundCloudChart);
        chartTracks.push(...tracks.filter((track) => trackHasGenreTag(track, genreId)));
      } catch (error) {
        console.debug('[SoundCloudService] Published genre chart unavailable:', error);
      }
    }
    const cleanChart = cleanDiscoveryTracks(chartTracks, limit);
    if (cleanChart.length >= limit) return { data: cleanChart };
    const searches = await Promise.allSettled(
      config.queries.map((query) => this.search(query, Math.min(200, limit * 4))),
    );
    const candidates = [...cleanChart];
    for (const search of searches) {
      if (search.status !== 'fulfilled') continue;
      candidates.push(...search.value.data.filter((track) => trackHasGenreTag(track, genreId)));
    }
    return { data: cleanDiscoveryTracks(candidates, limit) };
  }

  /**
   * Search Autocomplete Suggestions (Rich suggestions with title and artist)
   */
  public static async getAutocomplete(query: string): Promise<AutocompleteSuggestion[]> {
    if (!query || query.trim().length < 2) return [];
    const cleanQ = query.trim();

    try {
      const clientId = await this.getSoundCloudKey();
      const trackUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(cleanQ)}&client_id=${clientId}&limit=6`;
      const userUrl = `https://api-v2.soundcloud.com/search/users?q=${encodeURIComponent(cleanQ)}&client_id=${clientId}&limit=2`;

      const [trackSettled, userSettled] = await Promise.allSettled([
        this.fetchProviderJson<SoundCloudPage<SoundCloudTrack>>(trackUrl),
        this.fetchProviderJson<SoundCloudPage<SoundCloudUser>>(userUrl),
      ]);

      const suggestions: AutocompleteSuggestion[] = [];

      // Surfacing top matching artists first
      if (userSettled.status === 'fulfilled' && Array.isArray(userSettled.value?.collection)) {
        for (const user of userSettled.value.collection) {
          if (!user || !user.username) continue;
          const avatar = (user.avatar_url || '').replace('-large.', '-t300x300.');
          suggestions.push({
            id: `sc_art_${user.id}`,
            title: user.username,
            artist: 'Исполнитель',
            type: 'artist',
            source: 'soundcloud',
            picture: avatar || undefined,
          });
        }
      }

      // Track suggestions
      const items =
        trackSettled.status === 'fulfilled' && Array.isArray(trackSettled.value?.collection)
          ? trackSettled.value.collection
          : [];

      for (const track of transformSCTracks(items)) {
        if (track.playbackUnavailable) continue;
        suggestions.push({
          id: track.id,
          title: track.title,
          artist: track.artist.name,
          type: 'track',
          source: 'soundcloud',
          picture: track.cover_url || undefined,
          track,
        });
      }

      // If fewer than 5 items, add query text suggestions
      if (suggestions.length < 5) {
        const queryUrl = `https://api-v2.soundcloud.com/search/queries?q=${encodeURIComponent(cleanQ)}&client_id=${clientId}&limit=5`;
        const qJson =
          await this.fetchProviderJson<SoundCloudPage<{ query?: string; output?: string }>>(
            queryUrl,
          );
        const qItems = qJson?.collection || [];
        for (const q of qItems) {
          const text = q.query || q.output;
          if (text && !suggestions.some((s) => s.title.toLowerCase() === text.toLowerCase())) {
            suggestions.push({
              id: `q_${text}`,
              title: text,
              artist: 'Поиск',
              type: 'track',
            });
          }
        }
      }

      return suggestions.slice(0, 6);
    } catch (e) {
      return [];
    }
  }

  /**
   * Helper to resolve audio stream URL from a list of transcodings
   */
  private static streamEndpointKey(raw: string): string {
    try {
      const url = new URL(raw);
      url.searchParams.delete('client_id');
      return url.href;
    } catch {
      return '';
    }
  }

  private static async resolveStreamFromTranscodings(
    transcodings: SoundCloudTranscoding[],
    clientId: string,
    attempted = new Set<string>(),
    fullDuration = 0,
    preferAlternateFormat = false,
  ): Promise<string | null> {
    assertStreamResolveActive();
    if (!Array.isArray(transcodings) || transcodings.length === 0) return null;

    const validTranscodings = transcodings.filter((t) =>
      isFullSoundCloudTranscoding(t, fullDuration),
    );

    // Prevent the preview fallback from re-requesting a known encrypted/snipped rendition.
    for (const format of transcodings) {
      if (!validTranscodings.includes(format)) {
        const key = this.streamEndpointKey(format?.url || '');
        if (key) attempted.add(key);
      }
    }
    PlaybackLogger.debug(
      '[SoundCloud:Formats] described=' +
        transcodings.length +
        ' supported=' +
        validTranscodings.length +
        ' encrypted=' +
        transcodings.filter(
          (t) =>
            String(t?.format?.protocol || '').includes('encrypted') ||
            String(t?.url || '').includes('encrypted'),
        ).length,
    );
    // Prioritize progressive MP3 streams first, then unencrypted HLS streams
    const sorted = [...validTranscodings].sort((a, b) => {
      const aIsProg = a.format?.protocol === 'progressive' ? 1 : 0;
      const bIsProg = b.format?.protocol === 'progressive' ? 1 : 0;
      return bIsProg - aIsProg;
    });

    // Try a different rendition of this recording after its first CDN/decoder failed.
    if (preferAlternateFormat) sorted.reverse();
    let temporaryFailure: unknown;
    for (const tc of sorted) {
      try {
        const endpointKey = this.streamEndpointKey(tc.url);
        if (!endpointKey || attempted.has(endpointKey)) continue;
        attempted.add(endpointKey);
        const sep = tc.url.includes('?') ? '&' : '?';
        const streamEndpoint = `${tc.url}${sep}client_id=${clientId}`;
        const streamJson = await streamWait(
          this.fetchProviderJson<{ url?: string }>(streamEndpoint, false, true),
        );
        if (
          streamJson?.url &&
          typeof streamJson.url === 'string' &&
          streamJson.url.startsWith('http') &&
          !isSoundCloudPreviewUrl(streamJson.url)
        ) {
          PlaybackLogger.debug('[SoundCloud:Format] Selected recording rendition', {
            protocol: tc.format?.protocol,
            preset: tc.preset,
            alternate: preferAlternateFormat,
          });
          return streamJson.url;
        }
      } catch (e) {
        assertStreamResolveActive();
        if (getStreamResolveFailure(e) === 'rate-limit') throw e;
        if (getStreamResolveFailure(e)) temporaryFailure = e;
        // Continue to next transcoding
      }
    }

    if (temporaryFailure) throw temporaryFailure;
    return null;
  }

  private static streamCache = new Map<string, { url: string; expiresAt: number }>();
  private static STREAM_CACHE_TTL = 7 * 60 * 1000; // 7 minutes TTL for signed CDN URLs

  /**
   * Resolves direct high quality audio CDN stream URL from track
   */
  public static async getFullStreamUrl(
    track: Track & { forDownload?: boolean },
    options: StreamResolveOptions = {},
  ): Promise<string> {
    assertStreamResolveActive();
    if (!track) return '';
    const id = String(track.id || track.preview || track.title);
    const fresh = !!options.forceRefresh || !!track.forDownload;
    if (fresh) this.unavailableStreams.delete(id);
    else if ((this.unavailableStreams.get(id) || 0) > Date.now()) return '';
    const key = id + (fresh ? ':fresh' : ':normal');
    if (currentStreamResolveSignal()) return this.resolveFullStreamUrl(track, options);
    const pending = this.pendingStreams.get(key);
    if (pending) return pending;
    const request = this.resolveFullStreamUrl(track, options);
    this.pendingStreams.set(key, request);
    try {
      const url = await streamWait(request);
      if (url) this.unavailableStreams.delete(id);
      else if (
        !fresh &&
        !((this.streamCache.get(`stream:${track.id}`)?.expiresAt || 0) > Date.now())
      ) {
        if (this.unavailableStreams.size >= 300)
          this.unavailableStreams.delete(this.unavailableStreams.keys().next().value!);
        this.unavailableStreams.set(id, Date.now() + 5000);
      }
      return url;
    } finally {
      if (this.pendingStreams.get(key) === request) this.pendingStreams.delete(key);
    }
  }

  private static async resolveFullStreamUrl(
    track: Track & { forDownload?: boolean },
    options: StreamResolveOptions,
    recoverMissing = true,
  ): Promise<string> {
    assertStreamResolveActive();
    if (!track) return '';

    const startMs = Date.now();
    const attempted = new Set<string>();

    // Downloads always resolve a fresh URL — signed CDN links cached for
    // playback may already be expired, which yields 403 XML instead of audio.
    const bypassCache = !!track.forDownload || !!options.forceRefresh;

    // If stream URL is already resolved and fresh
    const now = Date.now();
    if (
      !bypassCache &&
      track.resolvedStreamUrl &&
      track.resolvedStreamUrl.startsWith('http') &&
      !track.resolvedStreamUrl.includes('api-v2.soundcloud.com') &&
      !isYouTubeAudioStreamUrl(track.resolvedStreamUrl) &&
      !isSoundCloudPreviewUrl(track.resolvedStreamUrl) &&
      typeof track.resolvedStreamTimestamp === 'number' &&
      now - track.resolvedStreamTimestamp < this.STREAM_CACHE_TTL
    ) {
      PlaybackLogger.debug(
        `[SoundCloud] Memory stream cache hit for "${track.title}" (id: ${track.id})`,
      );
      return track.resolvedStreamUrl;
    }

    const cacheKey = `stream:${track.id}`;
    if (!bypassCache && this.streamCache.has(cacheKey)) {
      const cached = this.streamCache.get(cacheKey);
      if (
        cached &&
        now < cached.expiresAt &&
        cached.url.startsWith('http') &&
        !cached.url.includes('api-v2.soundcloud.com') &&
        !isYouTubeAudioStreamUrl(cached.url) &&
        !isSoundCloudPreviewUrl(cached.url)
      ) {
        PlaybackLogger.debug(
          `[SoundCloud] Stream map cache hit for "${track.title}" (id: ${track.id})`,
        );
        return cached.url;
      }
    }

    PlaybackLogger.info(`[SoundCloud] Resolving stream for "${track.title}" (id: ${track.id})...`);

    try {
      const clientId = await streamShared(() => this.getSoundCloudKey());

      // Step 1: Fetch full track details to get progressive MP3 transcodings directly
      const rawId = String(track.id || '');
      let numericId = rawId.replace(/^sc_/, '');
      if (!/^\d+$/.test(numericId) && track.preview) {
        const match = track.preview.match(/tracks:(\d+)/) || track.preview.match(/tracks\/(\d+)/);
        if (match) numericId = match[1];
      }
      if (/^\d+$/.test(numericId)) {
        const trackEndpoint = `https://api-v2.soundcloud.com/tracks/${numericId}?client_id=${clientId}`;
        let metadataStatus = 0;
        const trackJson = await streamWait(
          this.fetchProviderJson<SoundCloudTrack>(
            trackEndpoint,
            false,
            true,
            undefined,
            (status) => {
              metadataStatus = status;
            },
          ),
        );
        if (metadataStatus === 404 || metadataStatus === 410) {
          if (
            recoverMissing &&
            !track.forDownload &&
            Number.isFinite(track.duration) &&
            track.duration > 0
          ) {
            const artist = typeof track.artist === 'string' ? track.artist : track.artist?.name;
            if (artist && track.title) {
              const found = await streamWait(this.search(artist + ' ' + track.title, 8));
              const matches = found.data
                .filter(
                  (candidate) =>
                    String(candidate.id).replace(/^sc_/, '') !== numericId &&
                    candidate.source === 'soundcloud' &&
                    candidate.duration > 0 &&
                    matchesImportedRecording(track, candidate),
                )
                .slice(0, 2);
              for (const candidate of matches) {
                const replacement = await streamWait(
                  this.resolveFullStreamUrl(candidate, options, false),
                );
                if (!replacement) continue;
                await recordResolvedAlias(track, candidate);
                if (this.streamCache.size >= this.MAX_CACHE_SIZE)
                  this.streamCache.delete(this.streamCache.keys().next().value!);
                this.streamCache.set(cacheKey, {
                  url: replacement,
                  expiresAt: Date.now() + this.STREAM_CACHE_TTL,
                });
                PlaybackLogger.info(
                  '[SoundCloud:Recovery] Removed recording ' +
                    numericId +
                    ' matched available recording ' +
                    candidate.id,
                );
                return replacement;
              }
            }
          }
          return '';
        }
        if (trackJson?.id !== undefined && String(trackJson.id) !== numericId) {
          PlaybackLogger.warn(
            '[SoundCloud:Identity] Metadata belongs to another recording; refusing playback',
          );
          return '';
        }
        if (isSoundCloudRestrictedTrack(trackJson)) return '';
        const fullDuration = Math.max(
          Number(trackJson?.full_duration) || 0,
          Number(trackJson?.duration) || 0,
        );
        const transcodings = trackJson?.media?.transcodings || [];

        const streamUrl = await streamWait(
          this.resolveStreamFromTranscodings(
            transcodings,
            clientId,
            attempted,
            fullDuration,
            !!options.preferAlternateFormat,
          ),
        );
        if (streamUrl) {
          if (this.streamCache.size >= this.MAX_CACHE_SIZE) {
            const oldest = this.streamCache.keys().next().value;
            if (oldest !== undefined) this.streamCache.delete(oldest);
          }
          this.streamCache.set(cacheKey, {
            url: streamUrl,
            expiresAt: Date.now() + this.STREAM_CACHE_TTL,
          });
          PlaybackLogger.info(
            `[SoundCloud] Stream resolved from transcodings in ${Date.now() - startMs}ms for "${track.title}" (numericId: ${numericId})`,
          );
          return streamUrl;
        }
      }

      // Step 2: Fallback to track.preview endpoint
      const previewKey = this.streamEndpointKey(track.preview || '');
      if (
        track.preview &&
        previewKey &&
        track.preview.includes('api-v2.soundcloud.com/media') &&
        !isSoundCloudPreviewUrl(track.preview) &&
        !attempted.has(previewKey)
      ) {
        const sep = track.preview.includes('?') ? '&' : '?';
        const streamEndpoint = `${track.preview}${sep}client_id=${clientId}`;
        const streamJson = await streamWait(
          this.fetchProviderJson<{ url?: string }>(streamEndpoint, false, true),
        );
        if (
          streamJson?.url &&
          typeof streamJson.url === 'string' &&
          streamJson.url.startsWith('http') &&
          !isSoundCloudPreviewUrl(streamJson.url)
        ) {
          if (this.streamCache.size >= this.MAX_CACHE_SIZE) {
            const oldest = this.streamCache.keys().next().value;
            if (oldest !== undefined) this.streamCache.delete(oldest);
          }
          this.streamCache.set(cacheKey, {
            url: streamJson.url,
            expiresAt: Date.now() + this.STREAM_CACHE_TTL,
          });
          PlaybackLogger.info(
            `[SoundCloud] Stream resolved from preview endpoint in ${Date.now() - startMs}ms for "${track.title}"`,
          );
          return streamJson.url;
        }
      }
    } catch (e) {
      assertStreamResolveActive();
      PlaybackLogger.warn(
        `[SoundCloud] Error resolving stream for "${track.title}" (id: ${track.id}) after ${Date.now() - startMs}ms:`,
        e,
      );
      console.error('[SoundCloudService] Stream resolve error:', e);
      if (getStreamResolveFailure(e)) throw e;
    }

    // Never return raw api-v2 endpoint as audio stream URL
    if (
      track.preview &&
      track.preview.startsWith('http') &&
      !track.preview.includes('api-v2.soundcloud.com') &&
      !isYouTubeAudioStreamUrl(track.preview) &&
      !isSoundCloudPreviewUrl(track.preview)
    ) {
      PlaybackLogger.info(
        `[SoundCloud] Using direct audio preview URL for "${track.title}" in ${Date.now() - startMs}ms`,
      );
      return track.preview;
    }

    PlaybackLogger.warn(
      `[SoundCloud] Failed to resolve stream for "${track.title}" (id: ${track.id}) after ${Date.now() - startMs}ms`,
    );
    return '';
  }

  /**
   * Get related tracks from SoundCloud's recommendation graph
   */
  public static async getRelatedTracks(
    trackId: string | number,
    limit: number = 20,
    signal?: AbortSignal,
  ): Promise<Track[]> {
    if (!trackId) return [];
    const rawId = String(trackId).replace(/^sc_/i, '').trim();
    if (!rawId || !/^\d+$/.test(rawId)) return [];

    signal?.throwIfAborted();
    try {
      const clientId = await this.getSoundCloudKey();
      const url = `https://api-v2.soundcloud.com/tracks/${rawId}/related?client_id=${clientId}&limit=${limit}`;
      const json = await this.fetchProviderJson<SoundCloudPage<SoundCloudTrack>>(
        url,
        false,
        false,
        signal,
      );
      return Array.isArray(json?.collection) ? transformSCTracks(json.collection) : [];
    } catch (e) {
      signal?.throwIfAborted();
      console.error('[SoundCloudService] getRelatedTracks error:', e);
      return [];
    }
  }

  /**
   * Search Artists / Users on SoundCloud
   */
  public static async searchArtists(query: string, limit: number = 6): Promise<Artist[]> {
    assertStreamResolveActive();
    if (!query || !query.trim()) return [];
    try {
      const clientId = await streamShared(() => this.getSoundCloudKey());
      const endpoint = `https://api-v2.soundcloud.com/search/users?q=${encodeURIComponent(query.trim())}&client_id=${clientId}&limit=${limit}`;
      const json = await streamWait(
        this.fetchProviderJson<SoundCloudPage<SoundCloudUser>>(
          endpoint,
          false,
          false,
          undefined,
          undefined,
          true,
        ),
      );
      if (!Array.isArray(json?.collection)) throw createStreamResolveError('provider');
      const items = json?.collection || [];
      return items.map((u) => {
        const rawAvatar = u.avatar_url || '';
        const hdAvatar = toSoundCloudHdCover(rawAvatar);
        return {
          id: `sc_art_${u.id}`,
          name: u.username,
          picture: hdAvatar || rawAvatar,
          picture_medium: hdAvatar || rawAvatar,
          picture_big: hdAvatar || rawAvatar,
          nb_album: u.track_count || 0,
          nb_fan: u.followers_count || 0,
          source: 'soundcloud' as const,
        };
      });
    } catch (e) {
      console.error('[SoundCloudService] searchArtists error:', e);
      assertStreamResolveActive();
      throw e;
    }
  }

  public static async getSearchTopTracks(id: string | number): Promise<Track[]> {
    const userId = String(id).replace(/^sc_(?:art_)?/i, '');
    if (!/^\d+$/.test(userId)) return [];
    const clientId = await streamShared(() => this.getSoundCloudKey());
    const result = await streamWait(
      this.fetchProviderJson<SoundCloudPage<SoundCloudTrack>>(
        `https://api-v2.soundcloud.com/users/${userId}/toptracks?client_id=${clientId}&limit=12`,
      ),
    );
    return Array.isArray(result?.collection)
      ? transformSCTracks(result.collection).filter((track) => !track.playbackUnavailable)
      : [];
  }

  private static readonly catalog = {
    key: () => this.getSoundCloudKey(),
    fetch: <T>(endpoint: string) => this.fetchProviderJson<T>(endpoint),
    artist: (id: string | number, name: string) => this.getArtist(id, name),
  };
  public static getArtist(
    idOrName: string | number,
    expectedArtistName?: string,
  ): Promise<ArtistDetails | null> {
    return fetchSoundCloudArtist(this.catalog, idOrName, expectedArtistName);
  }
  public static getArtistAllTracks(
    artistId: string | number,
    artistName: string,
  ): Promise<Track[]> {
    return fetchSoundCloudDiscography(this.catalog, artistId, artistName);
  }

  private static async fetchPlaylistTracksById(
    playlistId: string,
    albumTitle?: string,
    artistName?: string,
  ): Promise<Track[] | null> {
    const clientId = await this.getSoundCloudKey();
    const playlist = await this.fetchProviderJson<SoundCloudPlaylist>(
      `https://api-v2.soundcloud.com/playlists/${playlistId}?client_id=${clientId}`,
    );
    if (!Array.isArray(playlist?.tracks)) return null;
    const normalized = (value: string) => normalizeText(fixMojibake(value).normalize('NFKC'));
    if (albumTitle && normalized(playlist.title || '') !== normalized(albumTitle)) return null;
    if (artistName && normalized(playlist.user?.username || '') !== normalized(artistName))
      return null;

    const fullTracksMap = await fetchSoundCloudPlaylistTrackDetails(playlist.tracks, (ids) =>
      this.fetchProviderJson<SoundCloudTrack[]>(
        `https://api-v2.soundcloud.com/tracks?ids=${ids.join('%2C')}&client_id=${clientId}`,
      ),
    );

    return hydrateSoundCloudPlaylistTracks(playlist.tracks, fullTracksMap, {
      id: playlist.id ?? playlistId,
      title: fixMojibake(playlist.title || '') || albumTitle || 'Album',
      cover: extractPlaylistCover(playlist, playlist.user?.avatar_url),
    });
  }

  public static async getAlbumTracks(
    albumId?: string | number,
    albumTitle?: string,
    artistName?: string,
  ): Promise<Track[]> {
    const rawId = cleanSoundCloudPlaylistId(albumId);
    if (/^\d+$/.test(rawId)) {
      try {
        const tracks = await this.fetchPlaylistTracksById(rawId, albumTitle, artistName);
        if (tracks !== null) return tracks;
      } catch (e) {
        console.error('[SoundCloudService] getAlbumTracks error:', e);
      }
    }

    // Fallback: search specifically for playlists/albums on SoundCloud
    if (albumTitle && albumTitle !== 'Single' && albumTitle !== 'Unknown Album') {
      try {
        const q =
          artistName && artistName !== 'Unknown Artist'
            ? `${artistName} ${albumTitle}`
            : albumTitle;
        const playlists = await this.searchPlaylists(q, 8);
        if (playlists && playlists.length > 0) {
          const normTarget = albumTitle
            .normalize('NFKC')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]/gu, '')
            .trim();
          const normArtist = (artistName || '')
            .normalize('NFKC')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]/gu, '')
            .trim();

          // A playlist's album flag is not evidence that it belongs to the requested artist.
          const best = playlists.find((pl) => {
            const plTitle = fixMojibake(pl.title || '')
              .normalize('NFKC')
              .toLowerCase()
              .replace(/[^\p{L}\p{N}]/gu, '')
              .trim();
            const plAuthor = (pl.user?.username || '')
              .normalize('NFKC')
              .toLowerCase()
              .replace(/[^\p{L}\p{N}]/gu, '')
              .trim();
            const titleMatches = Boolean(normTarget && plTitle && plTitle === normTarget);
            const authorMatches = !normArtist || Boolean(plAuthor && plAuthor === normArtist);
            return titleMatches && authorMatches;
          });

          const bestId = cleanSoundCloudPlaylistId(best?.id);
          if (best && bestId && bestId !== rawId && /^\d+$/.test(bestId)) {
            const tracks = await this.fetchPlaylistTracksById(bestId, best.title, artistName);
            if (tracks !== null) return tracks;
          }
        }
      } catch (e) {
        console.warn('[SoundCloudService] getAlbumTracks playlist search fallback error:', e);
      }
    }

    return [];
  }

  /**
   * Search specifically for playlists and albums on SoundCloud
   */
  public static async searchPlaylists(query: string, limit = 10): Promise<SoundCloudPlaylist[]> {
    if (!query || !query.trim()) return [];
    try {
      const clientId = await this.getSoundCloudKey();
      const res = await this.fetchProviderJson<SoundCloudPage<SoundCloudPlaylist>>(
        `https://api-v2.soundcloud.com/search/playlists?q=${encodeURIComponent(query.trim())}&client_id=${clientId}&limit=${limit}`,
      );
      return res?.collection || [];
    } catch (e) {
      console.warn('[SoundCloudService] searchPlaylists error:', e);
      return [];
    }
  }
}
