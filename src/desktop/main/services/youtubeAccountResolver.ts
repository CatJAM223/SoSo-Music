import { timeYouTubeResolve } from './youtubeResolveTiming.ts';
import {
  assertStreamResolveActive,
  currentStreamResolveSignal,
  streamWait,
  streamShared,
} from './streamResolveContext.ts';
import { desktopProviderFetch } from './desktopFetch.ts';
import {
  createStreamResolveError,
  getStreamResolveFailure,
  streamHttpFailure,
} from '../../../shared/utils/streamResolveError.ts';
import {
  YOUTUBE_ACCOUNT_USER_AGENT,
  YOUTUBE_TV_USER_AGENT,
  parseYouTubeWatchPage,
  readYouTubeWatchPage,
  youtubeAccountMediaUserAgent,
} from './youtubeWatchPage.ts';
import type { Innertube } from 'youtubei.js';
import type { StreamResolveOptions } from '../../../shared/types/index.ts';
import {
  extractYouTubeAccountStream,
  extractYouTubeAccountVideo,
  isYouTubeStreamUrl,
  type YouTubeAccountStream,
} from './youtubeAccountStream.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import { probeYouTubeMedia, discardYouTubeResponse } from './youtubeMediaProbe.ts';
import { getYouTubeAudioAccessError } from '../../../shared/utils/youtubeAudioAccessError.ts';

const SAFARI_UA = YOUTUBE_ACCOUNT_USER_AGENT;

/** Categorize failures without recording signed URLs, cookies, or provider response bodies. */
export function accountAudioFailureReason(error: unknown): string {
  const message =
    error && typeof error === 'object' && 'message' in error ? String(error.message) : '';
  const cause = error && typeof error === 'object' && 'cause' in error ? error.cause : null;
  if (
    cause &&
    typeof cause === 'object' &&
    'message' in cause &&
    /^(no-supported-audio|no-supported-video|player-bootstrap|session-bootstrap|client-bootstrap|network|cdn-(?:http-\d{3}|redirect|response))$/.test(
      String(cause.message),
    )
  )
    return String(cause.message);
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  if (
    name === 'PlayerError' ||
    /Failed to get player|player data|signature timestamp/i.test(message)
  )
    return 'player-bootstrap';
  if (name === 'SessionError' || /JSPB|retrieve session data/i.test(message))
    return 'session-bootstrap';
  if (/Unsupported YouTube endpoint/.test(message)) return 'unsupported-endpoint';
  if (/session redirected/.test(message)) return 'session-redirect';
  if (/поддерживаемый аудиопоток/.test(message)) return 'no-supported-audio';
  if (/No valid URL to decipher/.test(message)) return 'no-stream-url';
  if (/поддерживаемый видеопоток/.test(message)) return 'no-supported-video';
  if (/signature|decipher|cipher/i.test(message)) return 'signature';
  if (/manifest unavailable/.test(message)) return 'manifest-unavailable';
  if (/fetch failed|failed to fetch|ERR_|ECONN|network|timeout|timed out/i.test(message))
    return 'network';
  if (name === 'TypeError' || name === 'SyntaxError') return 'client-bootstrap';
  return 'unknown';
}

/** Signed playback is independent of the desktop window and cookie store. */
export abstract class YouTubeAccountResolver<Status = unknown> {
  protected cookieHeader = '';
  protected epoch = 0;
  protected clientRequest: Promise<Innertube> | null = null;
  private deliveryRecovery: Promise<boolean> | null = null;
  private lastDeliveryRecoveryAt = 0;
  private preferredWatchUntil = 0;
  private preferredTvUntil = 0;
  protected playerCache = new Map<string, ArrayBuffer>();
  protected mutation: Promise<Status> | null = null;
  protected onChange: (invalidate?: boolean) => void;

  constructor(onChange: (invalidate?: boolean) => void) {
    this.onChange = onChange;
  }

  protected abstract fetchForAccount(url: string, init?: RequestInit): Promise<Response>;
  protected abstract recoverAccountDelivery(): Promise<unknown>;
  protected abstract evaluateCipher(code: string): Promise<Record<string, unknown>>;
  protected resolveTvMediaUrl?: (playerId: string, cipher: string) => Promise<string>;

  protected invalidate(notify = true): void {
    this.preferredWatchUntil = 0;
    this.preferredTvUntil = 0;
    this.epoch++;
    this.clientRequest = null;
    if (notify) this.onChange(true);
  }

  /** Active playback shares at most one recovery per 30 seconds; never remove login cookies. */
  private async recoverDelivery(): Promise<boolean> {
    if (this.deliveryRecovery) return this.deliveryRecovery;
    if (Date.now() - this.lastDeliveryRecoveryAt < 30000) return false;
    this.lastDeliveryRecoveryAt = Date.now();
    this.clientRequest = null;
    this.playerCache.clear();
    PlaybackLogger.info(
      '[YouTubeMusic:AccountRecovery] Refreshing player and network route after CDN 403; cookies preserved',
    );
    const recovery = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.recoverAccountDelivery(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
          }),
        ]);
      } catch {
        /* Try a fresh player response even when network refresh itself fails. */
      } finally {
        if (timer) clearTimeout(timer);
      }
      return true;
    })();
    this.deliveryRecovery = recovery;
    try {
      return await recovery;
    } finally {
      if (this.deliveryRecovery === recovery) this.deliveryRecovery = null;
    }
  }

  private async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    assertStreamResolveActive();
    const target =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(target);
    const youtube = url.hostname === 'www.youtube.com' || url.hostname === 'music.youtube.com';
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      (!youtube && !isYouTubeStreamUrl(target))
    ) {
      throw new Error('Unsupported YouTube endpoint');
    }
    const request = input instanceof Request ? input : null;
    const headers = new Headers(init?.headers ?? request?.headers);
    headers.set('User-Agent', youtubeAccountMediaUserAgent(target) ?? SAFARI_UA);
    if (youtube) {
      headers.set('Cookie', this.cookieHeader);
      headers.set('Origin', 'https://www.youtube.com');
      headers.set('Referer', 'https://www.youtube.com/');
    } else {
      headers.delete('Cookie');
      headers.delete('Authorization');
      headers.delete('X-Goog-Authuser');
    }
    let body = init?.body;
    if (!body && request && !['GET', 'HEAD'].includes(request.method))
      body = await streamWait(request.clone().text());
    if (url.pathname === '/youtubei/v1/player' && typeof body === 'string') {
      const payload = JSON.parse(body);
      if (payload.context?.client?.clientName === 'WEB') {
        Object.assign(payload.context.client, {
          browserName: 'Safari',
          browserVersion: '26.0',
          userAgent: SAFARI_UA,
          osName: 'Macintosh',
          osVersion: '15_7_3',
        });
        payload.playbackContext ??= {};
        payload.playbackContext.contentPlaybackContext ??= {};
        payload.playbackContext.contentPlaybackContext.html5Preference = 'HTML5_PREF_WANTS';
        body = JSON.stringify(payload);
      } else if (payload.context?.client?.clientName === 'TVHTML5') {
        Object.assign(payload.context.client, {
          clientVersion: '5.20260707',
          deviceMake: 'Samsung',
          deviceModel: 'UKS9800',
          osName: 'Tizen',
          osVersion: '2.4.0',
          userAgent: YOUTUBE_TV_USER_AGENT,
        });
        headers.set('X-YouTube-Client-Version', payload.context.client.clientVersion);
        headers.set('User-Agent', YOUTUBE_TV_USER_AGENT);
        body = JSON.stringify(payload);
      }
    }
    const signal = AbortSignal.any([
      AbortSignal.timeout(12000),
      ...((init?.signal ?? request?.signal) ? [init?.signal ?? request!.signal] : []),
      ...(currentStreamResolveSignal() ? [currentStreamResolveSignal()!] : []),
    ]);
    let current = target;
    for (let redirects = 0; redirects <= 2; redirects++) {
      const response = await streamWait(
        desktopProviderFetch(
          current,
          {
            ...init,
            method: init?.method ?? request?.method,
            headers,
            body,
            redirect: 'manual',
            credentials: youtube ? 'include' : 'omit',
            signal,
            ...(url.pathname === '/youtubei/v1/player' ? { cache: 'no-store' } : {}),
          },
          (target, options) => this.fetchForAccount(target, options),
        ),
      );
      if (response.status < 300 || response.status >= 400) {
        const failure = !response.ok && streamHttpFailure(response.status);
        if (failure) {
          await streamWait(discardYouTubeResponse(response));
          throw createStreamResolveError(failure);
        }
        return response;
      }
      const location = response.headers.get('location');
      await streamWait(discardYouTubeResponse(response));
      if (youtube) throw new Error('YouTube session redirected; reconnect the account');
      let next = '';
      try {
        if (location) next = new URL(location, current).href;
      } catch {
        assertStreamResolveActive();
        /* Reject malformed redirects. */
      }
      if (redirects < 2 && isYouTubeStreamUrl(next) && next !== current) {
        current = next;
        continue;
      }
      throw Object.assign(new Error('YouTube CDN redirect rejected'), {
        cause: new Error('cdn-redirect'),
      });
    }
    throw Object.assign(new Error('YouTube CDN redirect rejected'), {
      cause: new Error('cdn-redirect'),
    });
  }

  protected async getClient(): Promise<Innertube> {
    if (!this.clientRequest) {
      const epoch = this.epoch;
      const request = (async () => {
        const { createYouTubeAccountClient } = await import('./youtubeAccountClient.ts');
        const options: Parameters<typeof createYouTubeAccountClient>[0] = {
          cookie: this.cookieHeader,
          lang: 'ru',
          retrieve_player: true,
          enable_session_cache: false,
          generate_session_locally: false,
          user_agent: SAFARI_UA,
          fetch: (input, init) => this.fetch(input, init),
          cache: {
            cache_dir: '',
            get: async (key) => this.playerCache.get(key),
            set: async (key, value) => {
              if (epoch !== this.epoch) return;
              if (this.playerCache.size >= 8)
                this.playerCache.delete(this.playerCache.keys().next().value!);
              this.playerCache.set(key, new Uint8Array(value).slice().buffer);
            },
            remove: async (key) => {
              this.playerCache.delete(key);
            },
          },
        };
        let client: Innertube;
        try {
          client = await createYouTubeAccountClient(options, (code) => this.evaluateCipher(code));
        } catch (error) {
          if (
            epoch !== this.epoch ||
            getStreamResolveFailure(error) ||
            getYouTubeAudioAccessError(error) ||
            /network|timeout|unsupported-endpoint|session-redirect/.test(
              accountAudioFailureReason(error),
            )
          )
            throw error;
          // A broken iframe/session bootstrap must not prevent loading the same signed watch page.
          PlaybackLogger.warn(
            '[YouTubeMusic:AccountBootstrap] Falling back to watch-page player (' +
              accountAudioFailureReason(error) +
              ')',
          );
          client = await createYouTubeAccountClient(
            {
              ...options,
              generate_session_locally: true,
              retrieve_innertube_config: false,
              retrieve_player: false,
            },
            (code) => this.evaluateCipher(code),
          );
          if (epoch === this.epoch) this.preferredWatchUntil = Date.now() + 5 * 60 * 1000;
        }
        if (epoch !== this.epoch) throw new Error('YouTube account changed');
        return client;
      })();
      this.clientRequest = request;
      void request.catch(() => {
        if (this.clientRequest === request) this.clientRequest = null;
      });
    }
    return this.clientRequest;
  }

  /** A watch response uses the signed-in browser context when the bare player API cannot deliver media. */
  private async getWatchInfo(videoId: string, client: Innertube) {
    assertStreamResolveActive();
    const response = await streamWait(
      this.fetch('https://www.youtube.com/watch?v=' + encodeURIComponent(videoId), {
        cache: 'no-store',
      }),
    );
    const page = parseYouTubeWatchPage(await streamWait(readYouTubeWatchPage(response)), videoId);
    const { createYouTubeAccountPlayer, parseYouTubeAccountWatchInfo } = await streamWait(
      import('./youtubeAccountClient.ts'),
    );
    const player =
      page.playerId && page.playerId !== client.session.player?.player_id
        ? await streamWait(
            createYouTubeAccountPlayer(
              undefined,
              (input, init) => this.fetch(input, init),
              undefined,
              page.playerId,
            ),
          )
        : client.session.player;
    const info = parseYouTubeAccountWatchInfo(page.response, client.actions);
    PlaybackLogger.info(
      '[YouTubeMusic:AccountWatch] Loaded the same recording from the signed-in watch page',
    );
    return { info, player };
  }

  private async fetchManifest(url: string): Promise<string> {
    const response = await streamWait(this.fetch(url));
    if (!response.ok) {
      await streamWait(discardYouTubeResponse(response));
      throw new Error('YouTube manifest unavailable');
    }
    return response.text();
  }

  private tvPlayer(player: Innertube['session']['player']) {
    if (!player) return undefined;
    let nativeSignerFailed = false;
    return {
      decipher: async (...args: Parameters<typeof player.decipher>) => {
        const [, signatureCipher, cipher] = args;
        const signed = signatureCipher || cipher;
        if (signed && this.resolveTvMediaUrl && !nativeSignerFailed) {
          try {
            return await this.resolveTvMediaUrl(player.player_id, signed);
          } catch (error) {
            assertStreamResolveActive();
            nativeSignerFailed = true;
            const message = error instanceof Error ? error.message : '';
            if (/^YouTube TV [A-Za-z0-9 -]{1,90}$/.test(message))
              PlaybackLogger.debug('[YouTubeMusic:AccountTV] ' + message);
          }
        }
        return player.decipher(...args);
      },
    };
  }

  private async tryAccountTvAudio(
    videoId: string,
    client: Innertube,
    options: StreamResolveOptions,
    epoch: number,
  ): Promise<YouTubeAccountStream | null> {
    try {
      const info = await timeYouTubeResolve(videoId, 'account-tv-player', () =>
        client.getBasicInfo(videoId, { client: 'TV' }),
      );
      const formats = [
        ...(info.streaming_data?.adaptive_formats ?? []),
        ...(info.streaming_data?.formats ?? []),
      ];
      const direct = formats.filter((format) => !!format.url).length;
      const cipher = formats.filter((format) => format.signature_cipher || format.cipher).length;
      PlaybackLogger.debug(
        '[YouTubeMusic:AccountTV] status=' +
          String(info.playability_status?.status || 'unknown').replace(/[^A-Z_]/g, '') +
          ' sameId=' +
          (info.basic_info.id === videoId) +
          ' direct=' +
          direct +
          ' cipher=' +
          cipher +
          ' drm=' +
          formats.filter((format) => format.drm_families?.length).length,
        { direct, cipher },
      );
      if (epoch !== this.epoch || info.basic_info.id !== videoId) return null;
      let stream: YouTubeAccountStream;
      try {
        stream = await extractYouTubeAccountStream(
          videoId,
          info,
          this.tvPlayer(client.session.player),
          (url) => this.fetchManifest(url),
          options,
        );
      } catch (error) {
        assertStreamResolveActive();
        if (
          epoch !== this.epoch ||
          !direct ||
          !client.session.player ||
          accountAudioFailureReason(error) !== 'no-supported-audio'
        )
          throw error;
        // Prefer any successfully processed format. Only then try a direct URL
        // from the same response, subject to the same selection and delivery checks.
        const directFormats = formats.filter(
          (format) => format.url && !format.signature_cipher && !format.cipher,
        );
        PlaybackLogger.debug('[YouTubeMusic:AccountTV] Checking direct media URL', {
          reason: 'direct-fallback',
        });
        stream = await extractYouTubeAccountStream(
          videoId,
          {
            basic_info: info.basic_info,
            playability_status: info.playability_status,
            player_config: info.player_config,
            streaming_data: { formats: directFormats },
          },
          undefined,
          (url) => this.fetchManifest(url),
          options,
        );
      }
      const delivery = await timeYouTubeResolve(videoId, 'account-tv-delivery', () =>
        probeYouTubeMedia(stream.url, 'audio'),
      );
      if (epoch !== this.epoch || !delivery.ok) return null;
      this.preferredTvUntil = Date.now() + 5 * 60_000;
      PlaybackLogger.info('[YouTubeMusic:AccountRoute] track=' + videoId + ' via=tv');
      return { ...stream, url: delivery.url, deliveryVerified: true, client: 'TVHTML5' };
    } catch (error) {
      assertStreamResolveActive();
      if (getStreamResolveFailure(error) === 'rate-limit') throw error;
      const reason = getYouTubeAudioAccessError(error) || accountAudioFailureReason(error);
      PlaybackLogger.debug('[YouTubeMusic:AccountTV] No compatible stream (' + reason + ')', {
        reason,
      });
      return null;
    }
  }

  async resolve(
    videoId: string,
    options: StreamResolveOptions,
  ): Promise<YouTubeAccountStream | null> {
    assertStreamResolveActive();
    if (this.mutation) await streamShared(() => this.mutation);
    return this.resolveMedia(videoId, 'audio', options);
  }

  async resolveVideo(videoId: string): Promise<YouTubeAccountStream | null> {
    if (this.mutation) await this.mutation;
    return this.resolveMedia(videoId, 'video');
  }

  private async resolveMedia(
    videoId: string,
    kind: 'audio' | 'video',
    options: StreamResolveOptions = {},
  ): Promise<YouTubeAccountStream | null> {
    assertStreamResolveActive();
    // Tauri pushes WebView cookie changes to this resolver.
    if (!this.cookieHeader) return null;
    const epoch = this.epoch;
    const start = Date.now();
    let tvClient: Innertube | undefined;
    const canTryTv = () =>
      kind === 'audio' &&
      (options.prefetch || options.allowSessionRecovery || options.allowAccountFallback);
    let triedTv = false;
    let stage: 'bootstrap' | 'player' | 'audio' | 'video' | 'delivery' = 'bootstrap';
    try {
      // Reuse a verified route briefly across songs, rather than paying the same 403 on every click.
      let formatFallbackError: unknown;
      let useWatchPage = kind === 'audio' && Date.now() < this.preferredWatchUntil;
      for (let attempt = 0; attempt < 2; attempt++) {
        const client = await timeYouTubeResolve(videoId, 'account-bootstrap', () =>
          streamShared(() => this.getClient()),
        );
        if (Date.now() < this.preferredWatchUntil && (kind === 'audio' || !client.session.player))
          useWatchPage = true;
        stage = 'player';
        let watch: Awaited<ReturnType<YouTubeAccountResolver['getWatchInfo']>> | undefined;
        if (useWatchPage) {
          try {
            watch = await timeYouTubeResolve(videoId, 'account-watch', () =>
              this.getWatchInfo(videoId, client),
            );
          } catch (error) {
            assertStreamResolveActive();
            if (epoch !== this.epoch) throw error;
            if (formatFallbackError && !getYouTubeAudioAccessError(error)) {
              stage = kind;
              throw formatFallbackError;
            }
            if (getStreamResolveFailure(error)) throw error;
            // A per-recording access restriction must never be replaced with a different source.
            if (getYouTubeAudioAccessError(error)) throw error;
            if (kind === 'audio') this.preferredWatchUntil = 0;
            PlaybackLogger.warn(
              '[YouTubeMusic:AccountWatch] Watch response unavailable' +
                (attempt === 0 || kind === 'video' || options.allowSessionRecovery
                  ? '; using a fresh player response'
                  : ' during prefetch'),
            );
          }
        }
        if (epoch !== this.epoch) throw createStreamResolveError('provider');
        // A speculative watch failure must not repeat the identical API URL that just failed.
        if (
          useWatchPage &&
          !watch &&
          attempt > 0 &&
          kind === 'audio' &&
          !options.allowSessionRecovery
        ) {
          stage = 'delivery';
          const failure = new Error('YouTube media delivery failed');
          Object.assign(failure, { cause: new Error('cdn-http-403') });
          throw failure;
        }
        const info =
          watch?.info ??
          (await timeYouTubeResolve(videoId, 'account-player', () =>
            client.getBasicInfo(videoId, { client: 'WEB' }),
          ));
        stage = kind;
        const data = info.streaming_data;
        const described = [...(data?.formats || []), ...(data?.adaptive_formats || [])];
        const addressed = described.filter(
          (format) => !!(format.url || format.signature_cipher || format.cipher),
        );
        if (
          kind === 'audio' &&
          info.basic_info.id === videoId &&
          info.playability_status?.status === 'OK' &&
          (data?.server_abr_streaming_url || (!addressed.length && !data?.hls_manifest_url))
        ) {
          tvClient = client;
        }
        PlaybackLogger.debug(
          '[YouTubeMusic:AccountFormats] media=' +
            kind +
            ' described=' +
            described.length +
            ' addressed=' +
            addressed.length +
            ' audioOnly=' +
            addressed.filter((format) => format.mime_type?.startsWith('audio/')).length +
            ' hls=' +
            !!data?.hls_manifest_url +
            ' progressive=' +
            addressed
              .filter((format) => format.mime_type?.startsWith('video/'))
              .map((format) => format.itag)
              .join(','),
        );
        if (!data?.hls_manifest_url && !addressed.length) {
          PlaybackLogger.warn(
            '[YouTubeMusic:AccountFormats] media=' +
              kind +
              ' described=' +
              described.length +
              ' playable=0 hls=false sabr=' +
              !!data?.server_abr_streaming_url,
          );
        }
        const extract = kind === 'audio' ? extractYouTubeAccountStream : extractYouTubeAccountVideo;
        let stream: YouTubeAccountStream;
        try {
          stream = await timeYouTubeResolve(videoId, 'account-extract', () =>
            extract(
              videoId,
              info,
              watch?.player ?? client.session.player,
              (url) => this.fetchManifest(url),
              options,
            ),
          );
        } catch (error) {
          assertStreamResolveActive();
          if (getStreamResolveFailure(error) || getYouTubeAudioAccessError(error)) throw error;
          if (attempt === 0 && !watch) {
            // WEB can return formats without addresses even when SABR is absent. The same
            // signed-in recording's watch response is a delivery fallback, not a new login.
            // WEB has confirmed access to this recording. Reuse a recently verified
            // delivery route before paying for another unsupported watch page.
            if (
              canTryTv() &&
              tvClient &&
              Date.now() < this.preferredTvUntil &&
              accountAudioFailureReason(error) === 'no-supported-audio'
            ) {
              triedTv = true;
              const alternate = await this.tryAccountTvAudio(videoId, tvClient, options, epoch);
              if (epoch !== this.epoch) throw createStreamResolveError('provider');
              if (alternate) return alternate;
              this.preferredTvUntil = 0;
            }
            formatFallbackError = error;
            useWatchPage = true;
            PlaybackLogger.info(
              '[YouTubeMusic:AccountRecovery] Trying signed watch page after unsupported player formats',
            );
            continue;
          }
          throw error;
        }
        if (epoch !== this.epoch) throw createStreamResolveError('provider');
        stage = 'delivery';
        const delivery = await timeYouTubeResolve(videoId, 'account-delivery', () =>
          probeYouTubeMedia(stream.url, kind),
        );
        if (epoch !== this.epoch) throw createStreamResolveError('provider');
        if (!delivery.ok) {
          if (
            attempt === 0 &&
            ((delivery.reason === 'cdn-http' && delivery.status === 403) ||
              delivery.reason === 'cdn-response')
          ) {
            // Prefetch can try the same recording's watch response without touching session/cache state.
            const reset =
              delivery.reason === 'cdn-http' && kind === 'audio' && options.allowSessionRecovery
                ? await streamShared(() => this.recoverDelivery())
                : false;
            if (epoch !== this.epoch) throw createStreamResolveError('provider');
            useWatchPage = !watch;
            if (watch && kind === 'audio') this.preferredWatchUntil = 0;
            PlaybackLogger.info(
              '[YouTubeMusic:AccountRecovery] Trying ' +
                (useWatchPage ? 'signed watch page' : 'player API') +
                ' after CDN ' +
                (delivery.status || delivery.reason) +
                ' (cacheReset=' +
                reset +
                ')',
            );
            continue;
          }
          const failure = new Error('YouTube media delivery failed');
          Object.assign(failure, {
            cause: new Error(
              delivery.reason === 'cdn-http' ? 'cdn-http-' + delivery.status : delivery.reason,
            ),
          });
          throw failure;
        }
        if (kind === 'audio') {
          this.preferredWatchUntil = watch ? Date.now() + 5 * 60 * 1000 : 0;
          PlaybackLogger.debug(
            '[YouTubeMusic:AccountRoute] track=' +
              videoId +
              ' via=' +
              (watch ? 'watch' : 'player') +
              ' attempts=' +
              (attempt + 1),
          );
        }
        stream.url = delivery.url;
        stream.deliveryVerified = true;
        if (kind === 'audio')
          PlaybackLogger.info(
            '[YouTubeMusic:AccountAudio] track=' +
              videoId +
              ' delivery=' +
              (stream.audioContainer || 'progressive') +
              ' audioOnly=' +
              !stream.audioIncludesVideo +
              ' itag=' +
              (stream.audioItag || '?'),
          );
        if (stream.audioIncludesVideo)
          PlaybackLogger.info(
            '[YouTubeMusic:Account] Audio uses the smallest combined ' +
              (stream.audioContainer === 'hls' ? 'HLS' : 'progressive') +
              ' rendition; no audio-only stream was provided',
          );
        PlaybackLogger.info(
          '[YouTubeMusic:Account] Authenticated ' +
            kind +
            ' resolved for ' +
            videoId +
            ' in ' +
            (Date.now() - start) +
            'ms',
        );
        return stream;
      }
      throw new Error('YouTube media delivery failed');
    } catch (error) {
      assertStreamResolveActive();
      if (epoch !== this.epoch) throw createStreamResolveError('provider');
      if (getStreamResolveFailure(error)) throw error;
      const access = getYouTubeAudioAccessError(error);
      const reason = accountAudioFailureReason(error);
      if (
        !access &&
        !triedTv &&
        canTryTv() &&
        tvClient &&
        ['no-supported-audio', 'cdn-http-403', 'cdn-response'].includes(reason)
      ) {
        const stream = await this.tryAccountTvAudio(videoId, tvClient, options, epoch);
        if (epoch !== this.epoch) throw createStreamResolveError('provider');
        if (stream) return stream;
      }
      PlaybackLogger.warn(
        '[YouTubeMusic:Account] Authenticated playback failed for ' +
          videoId +
          (access ? ' (' + access + ')' : ' (stream unavailable)') +
          ' source=' +
          (kind === 'video'
            ? 'clip'
            : options.allowSessionRecovery
              ? 'playback'
              : options.allowAccountFallback
                ? 'download'
                : 'prefetch') +
          ' stage=' +
          stage +
          ' failure=' +
          (access || reason),
        { reason: access || reason },
      );
      if (access) throw error;
      const failure = new Error(
        kind === 'audio'
          ? 'Не удалось получить аудио через подключённый аккаунт.'
          : 'Не удалось получить клип через подключённый аккаунт.',
      );
      Object.assign(failure, { cause: new Error(reason) });
      throw failure;
    }
  }
}
