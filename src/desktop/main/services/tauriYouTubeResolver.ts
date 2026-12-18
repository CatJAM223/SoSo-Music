import { recoverDesktopNetwork } from './desktopFetch.ts';
import { getStreamResolveFailure } from '../../../shared/utils/streamResolveError.ts';
import { getYouTubeAudioAccessError } from '../../../shared/utils/youtubeAudioAccessError.ts';
import { buildYouTubeCookieHeader } from './youtubeAccountCookies.ts';
import { accountAudioFailureReason, YouTubeAccountResolver } from './youtubeAccountResolver.ts';

type Cookies = Parameters<typeof buildYouTubeCookieHeader>[0];

/** WebView2 owns the account store and runs the provider's cipher in an isolated window. */
export class TauriYouTubeResolver extends YouTubeAccountResolver {
  private readonly evaluate: (code: string) => Promise<Record<string, unknown>>;
  protected readonly resolveTvMediaUrl: (playerId: string, cipher: string) => Promise<string>;
  private readonly providerFetch: (url: string, init?: RequestInit) => Promise<Response>;

  constructor(
    onChange: () => void,
    evaluate: (code: string) => Promise<Record<string, unknown>>,
    resolveTvMediaUrl: (playerId: string, cipher: string) => Promise<string>,
    providerFetch: (url: string, init?: RequestInit) => Promise<Response>,
  ) {
    super(onChange);
    this.evaluate = evaluate;
    this.resolveTvMediaUrl = resolveTvMediaUrl;
    this.providerFetch = providerFetch;
  }

  setCookies(cookies: Cookies): boolean {
    const header = buildYouTubeCookieHeader(cookies);
    if (header !== this.cookieHeader) {
      this.cookieHeader = header;
      this.playerCache.clear();
      this.invalidate();
    }
    return Boolean(header);
  }

  // The caller already invalidated the catalog session. Keep the WebView login intact.
  resetPlaybackSession(): void {
    this.playerCache.clear();
    this.invalidate(false);
  }

  warmUp(): void {
    // getClient shares the pending bootstrap and drops it on failure.
    if (this.cookieHeader) void this.getClient().catch(() => {});
  }

  async refresh(): Promise<{ error?: string }> {
    if (!this.cookieHeader) return {};
    this.invalidate();
    this.playerCache.clear();
    try {
      await this.getClient();
      return {};
    } catch (error) {
      const code = getYouTubeAudioAccessError(error);
      return {
        error: code
          ? 'YouTube всё ещё требует проверку. Откройте YouTube и завершите её или импортируйте новую сессию из браузера.'
          : accountAudioFailureReason(error) === 'network' || getStreamResolveFailure(error)
            ? 'Не удалось обновить воспроизведение YouTube. Вход сохранён; проверьте соединение и попробуйте снова.'
            : 'Вход сохранён, но плеер не смог подготовить воспроизведение YouTube. Повторите попытку позже.',
      };
    }
  }

  protected async recoverAccountDelivery(): Promise<void> {
    await recoverDesktopNetwork();
  }

  protected fetchForAccount(url: string, init?: RequestInit): Promise<Response> {
    return this.providerFetch(url, init);
  }

  protected evaluateCipher(code: string): Promise<Record<string, unknown>> {
    return this.evaluate(code);
  }
}
