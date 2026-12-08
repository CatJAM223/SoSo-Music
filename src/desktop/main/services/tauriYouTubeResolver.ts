import { getStreamResolveFailure } from '../../../shared/utils/streamResolveError';
import { getYouTubeAudioAccessError } from '../../../shared/utils/youtubeAudioAccessError';
import { desktopFetch } from './desktopFetch';
import { buildYouTubeCookieHeader } from './youtubeAccountCookies';
import { accountAudioFailureReason, YouTubeAccountResolver } from './youtubeAccountResolver';

type Cookies = Parameters<typeof buildYouTubeCookieHeader>[0];

/** WebView2 owns the account store and runs the provider's cipher in an isolated window. */
export class TauriYouTubeResolver extends YouTubeAccountResolver {
  constructor(
    onChange: () => void,
    private readonly evaluate: (code: string) => Promise<Record<string, unknown>>,
    protected readonly resolveTvMediaUrl: (playerId: string, cipher: string) => Promise<string>,
  ) {
    super(onChange);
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

  protected async refreshCookies(): Promise<void> {
    // Rust sends changes from the private WebView2 cookie store.
  }

  protected async recoverAccountDelivery(): Promise<void> {
    // The common resolver invalidates its bootstrap state. Node uses the system HTTP transport.
  }

  protected fetchForAccount(url: string, init?: RequestInit): Promise<Response> {
    return desktopFetch(url, init);
  }

  protected evaluateCipher(code: string): Promise<Record<string, unknown>> {
    return this.evaluate(code);
  }
}
