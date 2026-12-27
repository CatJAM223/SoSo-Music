import { timeYouTubeResolve } from './youtubeResolveTiming.ts';
import {
  assertStreamResolveActive,
  currentStreamResolveSignal,
  streamWait,
  streamShared,
} from './streamResolveContext.ts';
import { sharedStreamResolver } from './sharedStreamResolver.ts';
import type { ChartRegion } from '../../../shared/utils/chartRegions.ts';
import {
  fetchYouTubeTopTracks,
  fetchYouTubeCharts,
  parseDiscoveryTracks,
} from './youtubeDiscovery.ts';
import { BoundedMap } from '../../../shared/utils/boundedCache.ts';
import {
  createStreamResolveError,
  getStreamResolveFailure,
  streamHttpFailure,
  streamTransportFailure,
} from '../../../shared/utils/streamResolveError.ts';
import type {
  Album,
  Artist,
  ArtistDetails,
  StreamResolveOptions,
  Track,
} from '../../../shared/types/index.ts';
import {
  clipTitle,
  selectDataApiClip,
  selectMusicClip,
} from '../../../shared/services/parsers/youtubeClips.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import { YouTubeMusicTransport } from './youtubeMusicTransport.ts';
import { probeYouTubeMedia } from './youtubeMediaProbe.ts';
import { type YouTubeAccountStream } from './youtubeAccountStream.ts';
import { recoverDesktopNetwork, resetDesktopYouTubeSession } from './desktopFetch.ts';
import {
  classifyYouTubeAudioAccessError,
  getYouTubeAudioAccessError,
  YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE,
} from '../../../shared/utils/youtubeAudioAccessError.ts';
import {
  getVideoPlaybackError,
  isAgeRestrictedVideo,
  VIDEO_AGE_RESTRICTED,
  VIDEO_BOT_CHECK,
  VIDEO_LOGIN_REQUIRED,
} from '../../../shared/utils/videoPlaybackError.ts';
import {
  parseDuration,
  cleanYTTitle,
  parseYouTubeRadioResponse,
  type YouTubeStreamFormat,
  selectYouTubeAudioFormat,
} from '../../../shared/services/parsers/youtubeMusicParser.ts';
import type { YouTubeCatalogClient } from './youtubeCatalogClient.ts';
import { searchTracks, searchArtists, searchAlbums } from './youtubeCatalogSearch.ts';
import { fetchArtist, getArtistAllTracks } from './youtubeArtistCatalog.ts';
import { resolveAlbumBrowseId, getAlbumTracks } from './youtubeAlbumCatalog.ts';

function hasDirectUrl(
  format: YouTubeStreamFormat,
): format is YouTubeStreamFormat & { url: string } {
  return typeof format?.url === 'string' && format.url.startsWith('http');
}

export { parseDuration, cleanYTTitle };

class YouTubeAudioSessionChanged extends Error {}

export class YouTubeMusicService {
  private static searchCache = new BoundedMap<
    string,
    { data: Track[]; total: number; expiresAt: number }
  >(
    300,
    (entry) => entry.expiresAt,
    () => Date.now(),
  );
  private static discoverySongsCache = new BoundedMap<string, { data: Track[]; expiresAt: number }>(
    64,
    (value) => value.expiresAt,
  );
  private static artistCatalogCache = new BoundedMap<
    string,
    { details: ArtistDetails; expiresAt: number }
  >(32, (value) => value.expiresAt);
  private static artistCatalogRequests = new Map<string, Promise<ArtistDetails | null>>();
  private static streamCache = new BoundedMap<
    string,
    { url: string; expiresAt: number; via?: 'account' | 'anonymous'; client?: 'TVHTML5' }
  >(128, (entry) => entry.expiresAt);
  private static videoStreamRequests = new Map<string, Promise<string>>();
  private static videoStreamCache = new BoundedMap<string, { url: string; expiresAt: number }>(
    128,
    (entry) => entry.expiresAt,
  );
  private static recordingGain = new Map<string, number>();
  public static getRecordingGain(videoId: string): number | undefined {
    return this.recordingGain.get(this.cleanVideoId(videoId));
  }
  private static videoDurationCache = new BoundedMap<string, number>(1000);
  private static STREAM_CACHE_TTL = 7 * 60 * 1000;
  private static audioStreamRequests = new Map<string, Promise<string>>();
  private static playerStreamRequests = new Map<string, Promise<string>>();
  private static playerStreamOptions = new Map<string, StreamResolveOptions>();
  private static audioAccessFailures = new Map<
    string,
    { code: string; expiresAt: number; prefetchOnly?: boolean }
  >();
  private static AUDIO_ACCESS_FAILURE_TTL = 30 * 1000;
  private static visitorDataRequest: Promise<string> | null = null;
  private static sessionEpoch = 0;
  private static sessionRecoveryRequest: Promise<void> | null = null;
  private static lastSessionRecoveryAt = Number.NEGATIVE_INFINITY;

  private static accountResolver:
    | ((videoId: string, options: StreamResolveOptions) => Promise<YouTubeAccountStream | null>)
    | null = null;

  private static accountVideoResolver:
    ((videoId: string) => Promise<YouTubeAccountStream | null>) | null = null;

  public static setAccountVideoResolver(
    resolver: typeof YouTubeMusicService.accountVideoResolver,
  ): void {
    this.accountVideoResolver = resolver;
    this.invalidateSessionCaches();
  }

  public static getStreamRoute(
    videoId: string,
  ): { via: 'account' | 'anonymous'; client: 'WEB' | 'VISIONOS' | 'TVHTML5' } | undefined {
    const stream = this.streamCache.get(this.cleanVideoId(videoId));
    if (!stream?.via || Date.now() >= stream.expiresAt) return undefined;
    return {
      via: stream.via,
      client: stream.client ?? (stream.via === 'account' ? 'WEB' : 'VISIONOS'),
    };
  }

  private static logStreamRoute(videoId: string, cache: 'hit' | 'miss'): void {
    const route = this.getStreamRoute(videoId);
    if (route)
      PlaybackLogger.info(
        '[YouTubeMusic:Route] track=' +
          videoId +
          ' via=' +
          route.via +
          ' client=' +
          route.client +
          ' urlCache=' +
          cache,
      );
  }

  public static setAccountResolver(resolver: typeof YouTubeMusicService.accountResolver): void {
    this.accountResolver = resolver;
    this.invalidateSessionCaches();
  }

  /** Account changes invalidate denied/cached URLs without touching stored credentials. */
  public static invalidateSessionCaches(): void {
    this.sessionEpoch++;
    sharedStreamResolver.invalidate();
    this.cachedVisitorData = null;
    this.visitorRetryAfter = 0;
    this.visitorDataRequest = null;
    this.streamCache.clear();
    this.videoStreamCache.clear();
    this.videoStreamRequests.clear();
    this.audioAccessFailures.clear();
    this.artistCatalogCache.clear();
    this.searchCache.clear();
    this.discoverySongsCache.clear();
    this.videoDurationCache.clear();
  }

  private static resetSession(): Promise<void> {
    if (this.sessionRecoveryRequest) return this.sessionRecoveryRequest;
    this.lastSessionRecoveryAt = Date.now();
    this.invalidateSessionCaches();
    PlaybackLogger.info('[YouTubeMusic:Session] Resetting session cache before one playback retry');
    const reset = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          resetDesktopYouTubeSession(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('YouTube session reset timed out')), 5000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    this.sessionRecoveryRequest = reset;
    void reset
      .finally(() => {
        if (this.sessionRecoveryRequest === reset) this.sessionRecoveryRequest = null;
      })
      .catch(() => {});
    return reset;
  }

  public static cleanVideoId(videoId: string | null | undefined): string {
    return String(videoId || '')
      .replace(/^yt_/, '')
      .replace(/^yt_art_/, '')
      .trim();
  }

  // Innertube search filters (from Kopuz & ytmusicapi protobuf specs)
  public static PARAMS = {
    SONGS: 'EgWKAQIIAWoMEAMQBBAJEAoQDhAV',
    VIDEOS: 'EgWKAQIQAWoMEAMQBBAJEAoQDhAV',
    ALBUMS: 'EgWKAQIYAWoMEAMQBBAJEAoQDhAV',
    ARTISTS: 'EgWKAQIgAWoMEAMQBBAJEAoQDhAV',
  };

  private static cachedVisitorData: { visitorData: string; expiresAt: number } | null = null;
  private static visitorRetryAfter = 0;

  /**
   * Retrieves or refreshes YouTube InnerTube visitorData
   */
  public static async getVisitorData(forceRefresh: boolean = false): Promise<string> {
    const now = Date.now();
    if (!forceRefresh && this.cachedVisitorData && now < this.cachedVisitorData.expiresAt) {
      return this.cachedVisitorData.visitorData;
    }
    if (!forceRefresh && now < this.visitorRetryAfter)
      return this.cachedVisitorData?.visitorData || '';

    if (this.visitorDataRequest) return this.visitorDataRequest;
    const request = this.requestVisitorData();
    this.visitorDataRequest = request;
    try {
      return await request;
    } finally {
      if (this.visitorDataRequest === request) this.visitorDataRequest = null;
    }
  }

  private static async requestVisitorData(): Promise<string> {
    const epoch = this.sessionEpoch;
    const now = Date.now();
    try {
      const res = await YouTubeMusicTransport.fetch(
        'https://music.youtube.com/youtubei/v1/visitor_id',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          },
          body: JSON.stringify({
            context: {
              client: {
                clientName: 'WEB_REMIX',
                clientVersion: '1.20250910.01.00',
                hl: 'en',
                gl: 'US',
              },
            },
          }),
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        },
      );

      if (res.ok) {
        const json = await res.json();
        const visitorData = json?.responseContext?.visitorData;
        if (epoch !== this.sessionEpoch) {
          if (this.sessionRecoveryRequest) await this.sessionRecoveryRequest;
          return this.getVisitorData();
        }
        if (visitorData && typeof visitorData === 'string') {
          this.cachedVisitorData = { visitorData, expiresAt: now + 12 * 60 * 60 * 1000 };
          this.visitorRetryAfter = 0;
          return visitorData;
        }
      }
    } catch (e) {
      console.warn('[YouTubeMusicService] Failed to fetch visitorData:', e);
    }

    if (epoch === this.sessionEpoch) this.visitorRetryAfter = Date.now() + 30000;
    return this.cachedVisitorData?.visitorData || '';
  }

  /**
   * Resolves direct high-quality audio stream URL using Kopuz VisionOS InnerTube client
   * Selects direct formats when YouTube allows playback for the current session.
   */
  public static async resolveDirectAudioStream(
    videoId: string,
    isRetry: boolean = false,
    forceRefresh: boolean = false,
    formatOptions: StreamResolveOptions = {},
  ): Promise<string> {
    assertStreamResolveActive();
    const cleanVid = this.cleanVideoId(videoId);
    if (!cleanVid) return '';
    // A working cached stream remains usable even if another video requires sign-in.
    const cached = this.streamCache.get(cleanVid);
    if (
      !forceRefresh &&
      !formatOptions.preferAlternateFormat &&
      cached &&
      Date.now() < cached.expiresAt
    ) {
      this.logStreamRoute(cleanVid, 'hit');
      return cached.url;
    }
    if (this.sessionRecoveryRequest)
      await timeYouTubeResolve(cleanVid, 'session-wait', () =>
        streamShared(() => this.sessionRecoveryRequest),
      );
    if (forceRefresh) this.audioAccessFailures.delete(cleanVid);
    const blocked = this.audioAccessFailures.get(cleanVid);
    const key = JSON.stringify([
      cleanVid,
      isRetry,
      forceRefresh,
      !!formatOptions.preferAlternateFormat,
      formatOptions.excludeItag || 0,
      !!formatOptions.allowSessionRecovery,
      !!formatOptions.allowAccountFallback,
      this.sessionEpoch,
    ]);
    const scoped = !!currentStreamResolveSignal();
    const pending = !scoped && this.audioStreamRequests.get(key);
    if (pending) return pending;
    const epoch = this.sessionEpoch;
    const request = (async () => {
      try {
        if (blocked && Date.now() < blocked.expiresAt) throw new Error(blocked.code);
        if (blocked) this.audioAccessFailures.delete(cleanVid);
        return await streamWait(
          this.requestCurrentAudioStream(cleanVid, isRetry, forceRefresh, formatOptions),
        );
      } catch (error) {
        assertStreamResolveActive();
        // A click can retry after a speculative delivery failure, including during
        // the anonymous fallback or after its failure has entered the cache.
        if (
          (formatOptions.allowSessionRecovery || formatOptions.allowAccountFallback) &&
          epoch === this.sessionEpoch &&
          getYouTubeAudioAccessError(error) === 'account-stream-unavailable' &&
          this.audioAccessFailures.get(cleanVid)?.prefetchOnly
        ) {
          this.audioAccessFailures.delete(cleanVid);
          return await streamWait(
            this.requestCurrentAudioStream(cleanVid, isRetry, forceRefresh, formatOptions),
          );
        }
        if (
          !formatOptions.allowSessionRecovery ||
          isRetry ||
          getYouTubeAudioAccessError(error) !== 'verification-required'
        )
          throw error;
        const pendingReset = this.sessionRecoveryRequest;
        const sessionChanged = epoch !== this.sessionEpoch;
        // One reset per challenged session, shared by concurrent playback requests.
        if (!pendingReset && !sessionChanged && Date.now() - this.lastSessionRecoveryAt < 30000)
          throw error;
        try {
          if (pendingReset) await streamShared(() => pendingReset);
          else if (!sessionChanged) await streamShared(() => this.resetSession());
        } catch (resetError) {
          assertStreamResolveActive();
          PlaybackLogger.warn('[YouTubeMusic:Session] Session reset failed', resetError);
          throw error;
        }
        try {
          const url = await streamWait(
            this.requestCurrentAudioStream(cleanVid, true, false, formatOptions),
          );
          PlaybackLogger.info(
            '[YouTubeMusic:Session] Playback retry completed' +
              (url ? ' successfully' : ' without a stream'),
          );
          return url;
        } catch (retryError) {
          assertStreamResolveActive();
          PlaybackLogger.warn(
            '[YouTubeMusic:Session] Verification still required after session reset',
          );
          throw retryError;
        }
      }
    })();
    if (!scoped) this.audioStreamRequests.set(key, request);
    try {
      return await streamWait(request);
    } finally {
      if (this.audioStreamRequests.get(key) === request) this.audioStreamRequests.delete(key);
    }
  }

  private static async requestCurrentAudioStream(
    videoId: string,
    isRetry: boolean,
    forceRefresh: boolean,
    options: StreamResolveOptions,
  ): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.requestSharedAudioStream(videoId, isRetry, forceRefresh, options);
      } catch (error) {
        assertStreamResolveActive();
        if (!(error instanceof YouTubeAudioSessionChanged)) throw error;
        if (attempt === 0 && this.sessionRecoveryRequest)
          await streamShared(() => this.sessionRecoveryRequest);
      }
    }
    throw createStreamResolveError('provider');
  }

  /** Playback and prefetch share transport work even though only playback may recover the session. */
  private static async requestSharedAudioStream(
    videoId: string,
    isRetry: boolean,
    forceRefresh: boolean,
    options: StreamResolveOptions,
  ): Promise<string> {
    assertStreamResolveActive();
    const key = JSON.stringify([
      videoId,
      isRetry,
      forceRefresh,
      !!options.preferAlternateFormat,
      options.excludeItag || 0,
      !!options.allowAccountFallback,
      this.sessionEpoch,
    ]);
    if (currentStreamResolveSignal())
      return this.requestDirectAudioStream(videoId, isRetry, forceRefresh, options);
    const pending = this.playerStreamRequests.get(key);
    if (pending) {
      // A click can join speculative work while the account request is in flight.
      // Promote that request before delivery fails; prefetch alone never resets a session.
      const sharedOptions = this.playerStreamOptions.get(key);
      if (options.allowSessionRecovery && sharedOptions) sharedOptions.allowSessionRecovery = true;
      return pending;
    }
    const sharedOptions = { ...options };
    this.playerStreamOptions.set(key, sharedOptions);
    const request = this.requestDirectAudioStream(videoId, isRetry, forceRefresh, sharedOptions);
    this.playerStreamRequests.set(key, request);
    try {
      return await streamWait(request);
    } finally {
      if (this.playerStreamRequests.get(key) === request) {
        this.playerStreamRequests.delete(key);
        this.playerStreamOptions.delete(key);
      }
    }
  }

  private static async requestDirectAudioStream(
    videoId: string,
    isRetry: boolean = false,
    forceRefresh: boolean = false,
    formatOptions: StreamResolveOptions = {},
  ): Promise<string> {
    assertStreamResolveActive();
    if (!videoId) return '';
    const cleanVid = videoId.replace(/^yt_/, '').trim();
    if (!cleanVid) return '';

    const epoch = this.sessionEpoch;
    const startMs = Date.now();
    const now = Date.now();
    if (forceRefresh || formatOptions.preferAlternateFormat) this.streamCache.delete(cleanVid);
    const cached = this.streamCache.get(cleanVid);
    if (!forceRefresh && !formatOptions.preferAlternateFormat && cached && now < cached.expiresAt) {
      this.logStreamRoute(cleanVid, 'hit');
      return cached.url;
    }

    let accountDeliveryRejected = false;
    let accountFormatUnavailable = false;
    let prefetchOnly = false;
    if (this.accountResolver) {
      let accountStream: YouTubeAccountStream | null = null;
      try {
        accountStream = await timeYouTubeResolve(cleanVid, 'account', () =>
          this.accountResolver!(cleanVid, formatOptions),
        );
      } catch (error) {
        assertStreamResolveActive();
        // Never use a result belonging to an account that changed during resolution.
        if (epoch !== this.sessionEpoch) throw new YouTubeAudioSessionChanged();
        if (getStreamResolveFailure(error)) throw error;
        if (error instanceof Error && getYouTubeAudioAccessError(error) === 'age-restricted') {
          this.audioAccessFailures.set(cleanVid, {
            code: error.message,
            expiresAt: Date.now() + this.AUDIO_ACCESS_FAILURE_TTL,
          });
          while (this.audioAccessFailures.size > 100)
            this.audioAccessFailures.delete(this.audioAccessFailures.keys().next().value!);
          throw error;
        }
        const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : null;
        accountFormatUnavailable =
          cause instanceof Error && ['no-supported-audio', 'cdn-response'].includes(cause.message);
        prefetchOnly = !formatOptions.allowSessionRecovery && !formatOptions.allowAccountFallback;
        accountDeliveryRejected = !!(
          cause &&
          typeof cause === 'object' &&
          'message' in cause &&
          cause.message === 'cdn-http-403'
        );
        // A partial/expired login must not disable publicly available playback.
        // The anonymous request still enforces YouTube's own access checks for this same video.
        PlaybackLogger.warn(
          '[YouTubeMusic] Account stream unavailable; trying anonymous playback for ' + cleanVid,
        );
      }
      if (epoch !== this.sessionEpoch) throw new YouTubeAudioSessionChanged();
      if (
        accountStream?.audioIncludesVideo &&
        accountStream.audioContainer === 'progressive' &&
        !accountStream.deliveryVerified
      ) {
        const playable = await streamWait(this.checkAccountMediaUrl(accountStream.url, 'audio'));
        if (epoch !== this.sessionEpoch) throw new YouTubeAudioSessionChanged();
        if (!playable) {
          PlaybackLogger.warn(
            '[YouTubeMusic:AudioRoute] track=' +
              cleanVid +
              ' account CDN rejected; trying anonymous route',
          );
          accountDeliveryRejected = true;
          accountStream = null;
        }
      }
      if (accountStream) {
        if (accountStream.duration && accountStream.duration > 0)
          this.videoDurationCache.set(cleanVid, accountStream.duration);
        if (typeof accountStream.gainDb === 'number') {
          if (this.recordingGain.size >= 128)
            this.recordingGain.delete(this.recordingGain.keys().next().value!);
          this.recordingGain.set(cleanVid, accountStream.gainDb);
        }
        this.streamCache.set(cleanVid, {
          url: accountStream.url,
          expiresAt: Date.now() + this.STREAM_CACHE_TTL,
          via: 'account',
          client: accountStream.client,
        });
        this.logStreamRoute(cleanVid, 'miss');
        return accountStream.url;
      }
    }

    PlaybackLogger.info(
      `[YouTubeMusic] Resolving VisionOS audio stream for ${cleanVid}${isRetry ? ' (retry)' : ''}...`,
    );

    try {
      if (forceRefresh && !isRetry && !formatOptions.prefetch) {
        // Refresh this track without discarding healthy prefetches or its shared visitor session.
        this.videoStreamCache.delete(cleanVid);
        try {
          await streamShared(() => recoverDesktopNetwork());
        } catch (error) {
          assertStreamResolveActive();
          PlaybackLogger.warn(
            '[YouTubeMusic] Network refresh failed, reusing current client',
            error,
          );
        }
      }
      const visitorData = await timeYouTubeResolve(cleanVid, 'visitor', () =>
        streamShared(() =>
          this.getVisitorData(isRetry || (forceRefresh && !!formatOptions.preferAlternateFormat)),
        ),
      );

      const payload = {
        context: {
          client: {
            clientName: 'VISIONOS',
            clientVersion: '1.02',
            hl: 'en',
            gl: 'US',
            osName: 'visionOS',
            osVersion: '26.5.23O471',
            deviceMake: 'Apple',
            deviceModel: 'RealityDevice17,1',
            ...(visitorData ? { visitorData } : {}),
          },
          user: { lockedSafetyMode: false },
        },
        videoId: cleanVid,
        contentCheckOk: true,
        racyCheckOk: true,
      };

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
        'X-Goog-Api-Format-Version': '1',
        'X-YouTube-Client-Name': '101',
        'X-YouTube-Client-Version': '1.02',
      };
      if (visitorData) {
        headers['X-Goog-Visitor-Id'] = visitorData;
      }

      const res = await timeYouTubeResolve(cleanVid, 'player-request', () =>
        YouTubeMusicTransport.postPlayer(payload, headers),
      );

      if (!res.ok) {
        PlaybackLogger.warn(
          `[YouTubeMusic] Player API HTTP ${res.status} for ${cleanVid} after ${Date.now() - startMs}ms`,
        );
        if (!isRetry && (res.status === 401 || res.status === 403)) {
          return await streamWait(
            this.requestDirectAudioStream(cleanVid, true, forceRefresh, formatOptions),
          );
        }
        const failure = streamHttpFailure(res.status);
        if (failure) throw createStreamResolveError(failure);
        return '';
      }

      const json = await timeYouTubeResolve(cleanVid, 'player-body', () => res.json());
      const status = json?.playabilityStatus?.status;
      const reason = json?.playabilityStatus?.reason || '';
      if (status !== 'OK') {
        PlaybackLogger.warn(
          `[YouTubeMusic] Track ${cleanVid} playability status: ${status}${reason ? ` (${reason})` : ''} after ${Date.now() - startMs}ms`,
        );
        const anonymousAccess = classifyYouTubeAudioAccessError(json.playabilityStatus);
        const accessCode =
          anonymousAccess &&
          (accountFormatUnavailable ||
            (accountDeliveryRejected &&
              getYouTubeAudioAccessError(anonymousAccess) === 'age-restricted'))
            ? YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE
            : anonymousAccess;
        if (accessCode) {
          // Prefetch reports the challenge; active playback can attempt one session reset.
          if (epoch !== this.sessionEpoch) throw new YouTubeAudioSessionChanged();
          const now = Date.now();
          for (const [id, failure] of this.audioAccessFailures) {
            if (failure.expiresAt <= now) this.audioAccessFailures.delete(id);
          }
          this.audioAccessFailures.delete(cleanVid);
          this.audioAccessFailures.set(cleanVid, {
            code: accessCode,
            prefetchOnly: prefetchOnly && accessCode === YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE,
            expiresAt: now + this.AUDIO_ACCESS_FAILURE_TTL,
          });
          while (this.audioAccessFailures.size > 100)
            this.audioAccessFailures.delete(this.audioAccessFailures.keys().next().value!);
          throw new Error(accessCode);
        }
        // The player owns the single fresh retry on an empty answer. Do not
        // repeat the entire signed + anonymous lookup inside each attempt.
        if (status === 'UNPLAYABLE') return '';
        console.warn(
          `[YouTubeMusicService] Player returned non-OK status: ${status}${reason ? ` (${reason})` : ''} for ${cleanVid}`,
        );
        return '';
      }

      if (json?.videoDetails?.videoId && json.videoDetails.videoId !== cleanVid) {
        PlaybackLogger.warn(
          '[YouTubeMusic:Identity] Player returned another recording; refusing playback for ' +
            cleanVid,
        );
        return '';
      }
      const responseVisitor = json?.responseContext?.visitorData;
      if (
        epoch === this.sessionEpoch &&
        typeof responseVisitor === 'string' &&
        responseVisitor.trim() &&
        responseVisitor.length <= 8192
      ) {
        this.cachedVisitorData = {
          visitorData: responseVisitor,
          expiresAt: Date.now() + 12 * 60 * 60 * 1000,
        };
        this.visitorRetryAfter = 0;
      }
      const providerLoudness = json?.playerConfig?.audioConfig?.loudnessDb;
      if (typeof providerLoudness === 'number' && Number.isFinite(providerLoudness)) {
        if (this.recordingGain.size >= 128)
          this.recordingGain.delete(this.recordingGain.keys().next().value!);
        this.recordingGain.set(cleanVid, Math.max(-24, Math.min(18, -providerLoudness)));
      }
      const lenSec = parseInt(json?.videoDetails?.lengthSeconds, 10);
      if (lenSec > 0 && epoch === this.sessionEpoch) {
        this.videoDurationCache.set(cleanVid, lenSec);
      }

      const formats: YouTubeStreamFormat[] = [
        ...(json?.streamingData?.adaptiveFormats || []),
        ...(json?.streamingData?.formats || []),
      ];

      const audioFormats = formats
        .filter(hasDirectUrl)
        .filter((f) => f.mimeType?.startsWith('audio/') || !f.fps);

      if (audioFormats.length === 0) {
        PlaybackLogger.warn(
          `[YouTubeMusic] No direct audio streams found in response for ${cleanVid} after ${Date.now() - startMs}ms`,
        );
        return '';
      }

      const best = selectYouTubeAudioFormat(audioFormats, formatOptions);
      if (!best && formatOptions.preferAlternateFormat) {
        PlaybackLogger.warn(`[YouTubeMusic] No other audio format for ${cleanVid}`);
      }
      const bestStreamUrl = best?.url;
      if (bestStreamUrl) {
        // A URL in a player response is not proof that the CDN serves audio.
        // Never warm the shared cache with an unverified anonymous fallback.
        if (
          formatOptions.prefetch &&
          !formatOptions.allowSessionRecovery &&
          (accountFormatUnavailable || accountDeliveryRejected)
        ) {
          const playable = await this.checkAccountMediaUrl(bestStreamUrl, 'audio');
          assertStreamResolveActive();
          if (epoch !== this.sessionEpoch) throw new YouTubeAudioSessionChanged();
          if (!playable) throw createStreamResolveError('provider');
        }
        if (epoch === this.sessionEpoch)
          this.streamCache.set(cleanVid, {
            url: bestStreamUrl,
            via: 'anonymous',
            expiresAt: Date.now() + this.STREAM_CACHE_TTL,
          });
        PlaybackLogger.info(
          `[YouTubeMusic] Stream resolved in ${Date.now() - startMs}ms for ${cleanVid} (itag=${best.itag || '?'}, mime=${best.mimeType?.split(';')[0] || '?'}, bitrate=${best.bitrate || best.audioBitrate || '?'})`,
        );
        this.logStreamRoute(cleanVid, 'miss');
        return bestStreamUrl;
      }
    } catch (e) {
      assertStreamResolveActive();
      if (e instanceof YouTubeAudioSessionChanged) throw e;
      if (getYouTubeAudioAccessError(e)) {
        if (
          accountDeliveryRejected &&
          getYouTubeAudioAccessError(e) !== 'account-stream-unavailable'
        ) {
          this.audioAccessFailures.delete(cleanVid);
          PlaybackLogger.warn(
            '[YouTubeMusic] Connected account media was rejected; an anonymous challenge does not mean the account needs another login',
          );
          throw createStreamResolveError('provider');
        }
        throw e;
      }
      PlaybackLogger.warn(
        `[YouTubeMusic] Network/API error resolving ${cleanVid} after ${Date.now() - startMs}ms:`,
        e,
      );
      console.warn('[YouTubeMusicService] resolveDirectAudioStream error:', e);
      const failure = getStreamResolveFailure(e) || streamTransportFailure(e);
      if (!isRetry && failure !== 'rate-limit' && !formatOptions.prefetch) {
        return await streamWait(
          this.requestDirectAudioStream(cleanVid, true, forceRefresh, formatOptions),
        );
      }
      if (getStreamResolveFailure(e)) throw e;
      throw createStreamResolveError(failure);
    }

    return '';
  }

  /**
   * Resolves direct high-quality video stream URL (MP4) using VisionOS InnerTube client
   * Eliminates YouTube iframe embed error 150 and plays natively in HTML5 <video>
   */
  public static async resolveDirectVideoStream(
    videoId: string,
    isRetry = false,
    forceRefresh = false,
  ): Promise<string> {
    const cleanVid = this.cleanVideoId(videoId);
    if (!cleanVid) return '';
    const epoch = this.sessionEpoch,
      key = epoch + ':' + cleanVid;
    if (forceRefresh) this.videoStreamCache.delete(cleanVid);
    else {
      const cached = this.videoStreamCache.get(cleanVid);
      if (cached && Date.now() < cached.expiresAt) return cached.url;
      const pending = this.videoStreamRequests.get(key);
      if (pending) return pending;
    }
    let request!: Promise<string>;
    request = (async () => {
      const url = await this.requestDirectVideoStream(cleanVid, isRetry);
      // A forced retry or account change supersedes the old request, including its cache writes.
      if (epoch !== this.sessionEpoch || this.videoStreamRequests.get(key) !== request) return '';
      if (url)
        this.videoStreamCache.set(cleanVid, { url, expiresAt: Date.now() + this.STREAM_CACHE_TTL });
      return url;
    })().finally(() => {
      if (this.videoStreamRequests.get(key) === request) this.videoStreamRequests.delete(key);
    });
    this.videoStreamRequests.set(key, request);
    return request;
  }

  /** A resolved WEB address may still be denied by the CDN (e.g. missing stream attestation). */
  private static async checkAccountVideoUrl(url: string): Promise<boolean> {
    return this.checkAccountMediaUrl(url, 'video');
  }

  private static async checkAccountMediaUrl(
    url: string,
    kind: 'audio' | 'video',
  ): Promise<boolean> {
    assertStreamResolveActive();
    return (await streamWait(probeYouTubeMedia(url, kind))).ok;
  }

  private static async requestDirectVideoStream(
    videoId: string,
    isRetry: boolean = false,
  ): Promise<string> {
    if (!videoId) return '';
    const cleanVid = videoId.replace(/^yt_/, '').trim();
    if (!cleanVid) return '';

    const epoch = this.sessionEpoch;

    try {
      let accountFormatUnavailable = false;
      if (this.accountVideoResolver) {
        try {
          const stream = await this.accountVideoResolver(cleanVid);
          if (epoch !== this.sessionEpoch) return '';
          if (stream?.url) {
            const playable =
              stream.deliveryVerified || (await this.checkAccountVideoUrl(stream.url));
            if (epoch !== this.sessionEpoch) return '';
            if (playable) {
              PlaybackLogger.info(
                '[YouTubeMusic:VideoRoute] clip=' + cleanVid + ' via=account client=WEB',
              );
              return stream.url;
            }
            PlaybackLogger.warn(
              '[YouTubeMusic:VideoRoute] clip=' +
                cleanVid +
                ' account CDN rejected; trying anonymous route',
            );
          }
        } catch (error) {
          if (epoch !== this.sessionEpoch) return '';
          if (getYouTubeAudioAccessError(error) === 'age-restricted')
            throw new Error(VIDEO_AGE_RESTRICTED);
          const cause = error instanceof Error && 'cause' in error ? error.cause : null;
          accountFormatUnavailable =
            cause instanceof Error && cause.message === 'no-supported-video';
          PlaybackLogger.warn(
            '[YouTubeMusic] Account clip unavailable; trying anonymous playback for ' + cleanVid,
          );
        }
      }
      const visitorData = await this.getVisitorData(isRetry);

      const payload = {
        context: {
          client: {
            clientName: 'VISIONOS',
            clientVersion: '1.02',
            hl: 'en',
            gl: 'US',
            osName: 'visionOS',
            osVersion: '26.5.23O471',
            deviceMake: 'Apple',
            deviceModel: 'RealityDevice17,1',
            ...(visitorData ? { visitorData } : {}),
          },
          user: { lockedSafetyMode: false },
        },
        videoId: cleanVid,
        contentCheckOk: true,
        racyCheckOk: true,
      };

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
        'X-Goog-Api-Format-Version': '1',
        'X-YouTube-Client-Name': '101',
        'X-YouTube-Client-Version': '1.02',
      };
      if (visitorData) {
        headers['X-Goog-Visitor-Id'] = visitorData;
      }

      const res = await YouTubeMusicTransport.postPlayer(payload, headers);

      if (!res.ok) {
        if (!isRetry && (res.status === 401 || res.status === 403)) {
          return await this.requestDirectVideoStream(cleanVid, true);
        }
        return '';
      }

      const json = await res.json();
      const status = json?.playabilityStatus?.status;
      if (accountFormatUnavailable && classifyYouTubeAudioAccessError(json?.playabilityStatus)) {
        throw new Error(YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE);
      }
      if (isAgeRestrictedVideo(json?.playabilityStatus)) {
        PlaybackLogger.warn(`[YouTubeMusic] Clip ${cleanVid} requires age verification`);
        throw new Error(VIDEO_AGE_RESTRICTED);
      }
      if (status !== 'OK') {
        if (!isRetry && (status === 'UNPLAYABLE' || status === 'LOGIN_REQUIRED')) {
          return await this.requestDirectVideoStream(cleanVid, true);
        }
        const access = classifyYouTubeAudioAccessError(json?.playabilityStatus);
        if (access)
          throw new Error(access.includes('BOT_CHECK') ? VIDEO_BOT_CHECK : VIDEO_LOGIN_REQUIRED);
        return '';
      }

      const formats: YouTubeStreamFormat[] = [
        ...(json?.streamingData?.formats || []),
        ...(json?.streamingData?.adaptiveFormats || []),
      ];

      const direct = formats.filter(hasDirectUrl).filter((f) => f.mimeType?.startsWith('video/'));
      const videoFormats = direct.filter((f) => f.mimeType?.startsWith('video/mp4'));
      if (!videoFormats.length) return direct[0]?.url ?? '';

      // Prefer the resolution closest to 720p for artwork previews.
      const distance = (f: YouTubeStreamFormat) =>
        Math.abs((f.height || parseInt(f.qualityLabel ?? '', 10) || 0) - 720);
      videoFormats.sort((a, b) => distance(a) - distance(b));

      PlaybackLogger.info(
        '[YouTubeMusic:VideoRoute] clip=' + cleanVid + ' via=anonymous client=VISIONOS',
      );
      const bestStreamUrl = videoFormats[0].url;
      if (bestStreamUrl) {
        return bestStreamUrl;
      }
    } catch (e) {
      if (getVideoPlaybackError(e) !== 'unavailable') throw e;
      console.warn('[YouTubeMusicService] resolveDirectVideoStream error:', e);
    }

    return '';
  }

  private static consecutiveFailures = 0;
  private static lastFailureTime = 0;
  private static CIRCUIT_BREAKER_COOLDOWN = 30 * 1000;
  private static INNERTUBE_TIMEOUT_MS = 5000;

  /**
   * Resolves dynamic language & country context for Innertube WEB_REMIX
   */
  private static getClientContext() {
    let hl = 'ru';
    let gl = 'US'; // gl: US ensures YouTube Music API is not geo-blocked
    try {
      const lang =
        (typeof navigator !== 'undefined' && navigator.language) ||
        (typeof process !== 'undefined' && (process.env.LANG || process.env.LC_ALL)) ||
        (typeof Intl !== 'undefined' && Intl.DateTimeFormat().resolvedOptions().locale) ||
        'ru';
      if (lang) {
        const parts = lang.split(/[-_.]/);
        // C/POSIX locales are process settings, not YouTube language codes.
        if (/^[a-z]{2,3}$/i.test(parts[0]) && parts[0].toLowerCase() !== 'und')
          hl = parts[0].toLowerCase();
        // Avoid RU country code on YouTube Music endpoints as it returns 403 / region disabled
        if (parts[1] && /^[a-z]{2}$/i.test(parts[1]) && parts[1].toUpperCase() !== 'RU') {
          gl = parts[1].toUpperCase();
        }
      }
    } catch {
      hl = 'ru';
      gl = 'US';
    }
    return {
      client: {
        clientName: 'WEB_REMIX',
        clientVersion: '1.20250910.01.00',
        hl,
        gl,
      },
    };
  }

  /**
   * Posts to music.youtube.com/youtubei/v1 using WEB_REMIX client context (ytmusicapi architecture)
   */
  private static async postInnertube(
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<any> {
    assertStreamResolveActive();
    signal?.throwIfAborted();
    if (
      this.consecutiveFailures >= 4 &&
      Date.now() - this.lastFailureTime < this.CIRCUIT_BREAKER_COOLDOWN
    ) {
      console.warn(
        `[YouTubeMusicService] Circuit breaker active (${this.consecutiveFailures} consecutive failures). Skipping request to ${path}`,
      );
      return null;
    }

    try {
      const res = await streamWait(
        YouTubeMusicTransport.postMusic(path, body, this.INNERTUBE_TIMEOUT_MS, signal),
      );
      if (res.ok) {
        const json = await streamWait(res.json());
        this.consecutiveFailures = 0;
        return json;
      }
      await streamWait(res.body?.cancel().catch(() => {}));
      PlaybackLogger.warn('[YouTubeMusic:API] endpoint=' + path + ' status=' + res.status);
      this.consecutiveFailures++;
      this.lastFailureTime = Date.now();
    } catch (e) {
      assertStreamResolveActive();
      signal?.throwIfAborted();
      this.consecutiveFailures++;
      this.lastFailureTime = Date.now();
      console.warn(`[YouTubeMusicService] postInnertube error:`, e);
    }

    return null;
  }

  private static catalogClient(): YouTubeCatalogClient {
    return {
      context: this.getClientContext(),
      params: this.PARAMS,
      postInnertube: (path, body, signal) => this.postInnertube(path, body, signal),
      rememberDuration: (id, duration) => {
        this.videoDurationCache.set(id, duration);
      },
    };
  }
  public static async getSearchTopTracks(id: string | number, name: string): Promise<Track[]> {
    return fetchYouTubeTopTracks(this.catalogClient(), id, name);
  }

  /** Genre discovery uses Songs only: no generic video/card fallback or estimated durations. */
  public static async searchSongs(query: string, limit = 25): Promise<{ data: Track[] }> {
    const cleanQuery = query.trim();
    if (!cleanQuery) return { data: [] };
    const cacheKey = `songs:${cleanQuery.toLocaleLowerCase()}:${limit}`;
    const cached = this.discoverySongsCache.get(cacheKey);
    if (cached) return cached;
    const response = await this.postInnertube('/youtubei/v1/search', {
      context: this.getClientContext(),
      query: cleanQuery,
      params: this.PARAMS.SONGS,
    });
    if (!response?.contents) throw new Error('YouTube Music songs are unavailable');
    const { data } = parseDiscoveryTracks(response, limit);
    if (data.length)
      this.discoverySongsCache.set(cacheKey, {
        data,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });
    return { data };
  }

  /**
   * Search official tracks on YouTube Music (WEB_REMIX protocol)
   */
  public static async search(
    query: string,
    limit: number = 25,
    signal?: AbortSignal,
  ): Promise<{ data: Track[]; total: number }> {
    assertStreamResolveActive();
    signal?.throwIfAborted();
    if (!query || !query.trim()) {
      return { data: [], total: 0 };
    }

    const cleanQ = query.trim();
    const cacheKey = `${cleanQ.toLowerCase()}_${limit}`;
    const cached = this.searchCache.get(cacheKey);
    if (cached) return cached;
    try {
      const { result, cacheable } = await searchTracks(this.catalogClient(), cleanQ, limit, signal);
      if (cacheable)
        this.searchCache.set(cacheKey, {
          ...result,
          expiresAt: Date.now() + (result.data.length ? 10 * 60_000 : 30_000),
        });
      return result;
    } catch (e) {
      assertStreamResolveActive();
      signal?.throwIfAborted();
      console.warn('[YouTubeMusicService] Search error:', e);
      return { data: [], total: 0 };
    }
  }

  /**
   * Resolves clean direct audio stream URL for a YouTube track.
   * Leverages Kopuz VisionOS InnerTube player to stream Opus (itag 251) or AAC (itag 140)
   * directly without any offscreen browser windows or signatureCipher decryption.
   */
  public static async getFullStreamUrl(
    track: Track,
    options: StreamResolveOptions = {},
  ): Promise<string> {
    assertStreamResolveActive();
    if (!track) return '';

    // Extract videoId from track ID or preview URL
    let videoId = '';
    const idStr = String(track.id || '').trim();
    if (idStr.startsWith('yt_') && !idStr.startsWith('yt_art_') && !idStr.startsWith('yt_alb_')) {
      videoId = idStr.replace(/^yt_/, '').trim();
    } else if (track.preview) {
      const match = track.preview.match(/(?:v=|\/embed\/|\/watch\?v=|\.be\/)([^&?#/]+)/);
      if (match) videoId = match[1];
    }

    if (!videoId) return '';
    const stream = await streamWait(
      this.resolveDirectAudioStream(videoId, false, options.forceRefresh, options),
    );
    if (stream) {
      const cachedDuration = this.videoDurationCache.get(videoId);
      if (cachedDuration && (!track.duration || track.duration === 180))
        track.duration = cachedDuration;
    }
    return stream;
  }

  /**
   * Fast official artist search on YouTube Music using PARAMS.ARTISTS
   */
  public static async searchArtists(
    query: string,
    limit: number = 6,
    strict = false,
  ): Promise<{ data: Artist[] }> {
    return searchArtists(this.catalogClient(), query, limit, strict);
  }
  /** Search official releases directly so album-name queries work in autocomplete. */
  public static async searchAlbums(query: string, limit: number = 5): Promise<Album[]> {
    return searchAlbums(this.catalogClient(), query, limit);
  }
  /**
   * Get artist details, top tracks, and full official albums from YouTube Music
   */
  public static async getArtist(
    idOrName: string | number,
    expectedArtistName?: string,
  ): Promise<ArtistDetails | null> {
    const key = JSON.stringify([String(idOrName), expectedArtistName || '']);
    const cached = this.artistCatalogCache.get(key);
    if (cached) return cached.details;
    const pending = this.artistCatalogRequests.get(key);
    if (pending) return pending;
    const request = fetchArtist(this.catalogClient(), this, idOrName, expectedArtistName);
    this.artistCatalogRequests.set(key, request);
    try {
      const details = await request;
      if (details) this.artistCatalogCache.set(key, { details, expiresAt: Date.now() + 60000 });
      return details;
    } finally {
      if (this.artistCatalogRequests.get(key) === request) this.artistCatalogRequests.delete(key);
    }
  }

  public static async resolveAlbumBrowseId(
    albumTitle: string,
    artistName?: string,
  ): Promise<string | null> {
    return resolveAlbumBrowseId(this.catalogClient(), albumTitle, artistName);
  }
  /**
   * Get all tracks from a YouTube Music album
   */
  public static async getAlbumTracks(
    albumIdOrBrowseId?: string | number,
    albumTitle?: string,
    artistName?: string,
  ): Promise<Track[]> {
    return getAlbumTracks(this.catalogClient(), albumIdOrBrowseId, albumTitle, artistName);
  }
  /**
   * Get all tracks for an artist (top tracks + tracks from all albums)
   */
  public static async getArtistAllTracks(
    idOrName: string | number,
    artistName?: string,
  ): Promise<Track[]> {
    return getArtistAllTracks(this, idOrName, artistName);
  }
  /**
   * Generates continuous Song Radio / Artist Radio via InnerTube Next watch playlist (from GooseOb/music_plr)
   */
  public static async getRadioTracks(
    videoId?: string,
    playlistId?: string,
    limit: number = 25,
    signal?: AbortSignal,
  ): Promise<Track[]> {
    signal?.throwIfAborted();
    const rawVid = (videoId || '').replace(/^yt_/, '');
    if (!rawVid && !playlistId) return [];

    const effectivePlaylistId = playlistId || `RDAMVM${rawVid}`;
    const clientContext = this.getClientContext();

    const body: Record<string, unknown> = {
      context: clientContext,
      isAudioOnly: true,
      enablePersistentPlaylistPanel: true,
    };
    if (rawVid) body.videoId = rawVid;
    if (effectivePlaylistId) body.playlistId = effectivePlaylistId;

    try {
      const json = await this.postInnertube('/youtubei/v1/next', body, signal);
      if (!json) return [];

      return parseYouTubeRadioResponse(json, limit);
    } catch (e) {
      signal?.throwIfAborted();
      console.warn('[YouTubeMusicService] getRadioTracks error:', e);
      return [];
    }
  }

  public static async searchViaYouTubeDataApi(
    artist: string,
    title: string,
    apiKey: string,
  ): Promise<string | null> {
    if (!apiKey || !apiKey.trim() || !title) return null;
    const cleanArtist = (artist || '').trim();
    const cleanTitle = clipTitle(title);
    if (!cleanTitle) return null;

    try {
      const query = `${cleanArtist} ${cleanTitle} official video`.trim();
      const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=8&q=${encodeURIComponent(
        query,
      )}&key=${encodeURIComponent(apiKey.trim())}`;

      const res = await YouTubeMusicTransport.fetch(url);
      if (!res.ok) {
        console.warn(
          `[YouTubeMusicService] YouTube Data API v3 error: ${res.status} ${res.statusText}`,
        );
        return null;
      }

      return selectDataApiClip(await res.json(), cleanArtist, cleanTitle);
    } catch (e) {
      console.warn('[YouTubeMusicService] searchViaYouTubeDataApi exception:', e);
    }
    return null;
  }

  /** Prefer the configured Data API, then use YouTube Music's dedicated video shelf. */
  public static async searchOfficialMusicVideo(
    artist: string,
    title: string,
    customApiKey?: string,
  ): Promise<string | null> {
    const cleanArtist = (artist || '').trim();
    const cleanTitle = clipTitle(title);
    if (!cleanTitle) return null;

    const effectiveApiKey = (customApiKey || process.env.YOUTUBE_API_KEY || '').trim();
    if (effectiveApiKey) {
      const dataApiVid = await this.searchViaYouTubeDataApi(
        cleanArtist,
        cleanTitle,
        effectiveApiKey,
      );
      if (dataApiVid) {
        void this.resolveDirectVideoStream(dataApiVid).catch(() => {});
        return dataApiVid;
      }
    }

    const query = `${cleanArtist} ${cleanTitle}`.trim();
    const clientContext = this.getClientContext();

    try {
      const response = await this.postInnertube('/youtubei/v1/search', {
        context: clientContext,
        query: query + ' official video',
        params: this.PARAMS.VIDEOS,
      });
      const id = selectMusicClip(response, cleanArtist, cleanTitle);
      if (id) void this.resolveDirectVideoStream(id).catch(() => {});
      return id;
    } catch (e) {
      console.warn('[YouTubeMusicService] searchOfficialMusicVideo error:', e);
    }

    return null;
  }

  /** Official weekly song ranking for the selected region; never a keyword search. */
  public static async getCharts(
    limit = 50,
    region: ChartRegion = 'GLOBAL',
  ): Promise<{ data: Track[]; total: number; ranking?: 'music-videos' }> {
    return fetchYouTubeCharts(this.catalogClient(), limit, region);
  }
}
