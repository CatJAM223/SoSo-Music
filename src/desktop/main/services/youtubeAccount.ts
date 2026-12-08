import { BrowserWindow, dialog, session, type CookiesSetDetails, type Session } from 'electron';
import fs from 'node:fs/promises';
import { electronFetch } from './electronFetch.ts';
import { getStreamResolveFailure } from '../../../shared/utils/streamResolveError.ts';
import type { YouTubeAccountStatus } from '../../../shared/types/index.ts';
import {
  buildYouTubeCookieHeader,
  parseYouTubeCookieFile,
  YOUTUBE_ACCOUNT_COOKIE_URL,
  type YouTubeAccountCookie,
} from './youtubeAccountCookies.ts';
import { PlaybackLogger } from './playbackLogger.ts';
import { getYouTubeAudioAccessError } from '../../../shared/utils/youtubeAudioAccessError.ts';
import {
  allowedYouTubeLoginUrl,
  isYouTubeLoginAccountHost,
  youtubeLoginHost,
} from './youtubeAccountNavigation.ts';
import { accountAudioFailureReason, YouTubeAccountResolver } from './youtubeAccountResolver.ts';

const ACCOUNT_PARTITION = 'persist:soso-youtube-account';

/** The account lives in Chromium's separate persistent cookie store, never in the library or renderer. */
export class YouTubeAccountService extends YouTubeAccountResolver<YouTubeAccountStatus> {
  private accountSession: Session;
  private loginWindow: BrowserWindow | null = null;
  private loginChildren = new Set<BrowserWindow>();
  private loginNeedsReload = false;
  private completeLogin: (() => void) | null = null;
  private error = '';
  private refreshError = '';
  private cipherQueue: Promise<unknown> = Promise.resolve();
  private importRequest: Promise<YouTubeAccountStatus> | null = null;
  private cookieTimer: ReturnType<typeof setTimeout> | undefined;
  private getParent: () => BrowserWindow | null;
  private onConnected: () => void;

  constructor(
    getParent: () => BrowserWindow | null,
    onChange: (invalidate?: boolean) => void,
    onConnected: () => void = () => {},
  ) {
    super(onChange);
    this.getParent = getParent;
    this.onConnected = onConnected;
    this.accountSession = session.fromPartition(ACCOUNT_PARTITION);
    this.accountSession.setPermissionRequestHandler((_contents, _permission, callback) =>
      callback(false),
    );
    this.accountSession.setPermissionCheckHandler(() => false);
    this.accountSession.cookies.on('changed', () => {
      if (this.cookieTimer) clearTimeout(this.cookieTimer);
      this.cookieTimer = setTimeout(() => {
        void this.refreshCookies()
          .then(() => this.completeLogin?.())
          .catch(() => {});
      }, 250);
    });
  }

  async status(): Promise<YouTubeAccountStatus> {
    await this.refreshCookies();
    return this.snapshot();
  }

  private snapshot(): YouTubeAccountStatus {
    return {
      connected: !!this.cookieHeader,
      loginOpen: !!this.loginWindow && !this.loginWindow.isDestroyed(),
      ...(this.error || this.refreshError ? { error: this.error || this.refreshError } : {}),
    };
  }

  private async readCookieHeader(): Promise<string> {
    const cookies = await this.accountSession.cookies.get({ url: YOUTUBE_ACCOUNT_COOKIE_URL });
    return buildYouTubeCookieHeader(cookies);
  }

  protected async refreshCookies(force = false): Promise<void> {
    if (this.mutation && !force) return;
    const epoch = this.epoch;
    const next = await this.readCookieHeader();
    if (epoch !== this.epoch || (this.mutation && !force)) return;
    if (next === this.cookieHeader) return;
    const identity = (header: string) =>
      header
        .split('; ')
        .filter((part) => /^(?:SAPISID|SID|__Secure-[13]P(?:APISID|SID))=/.test(part))
        .sort()
        .join('; ');
    const identityChanged = identity(next) !== identity(this.cookieHeader);
    this.cookieHeader = next;
    if (!identityChanged) return;
    this.error = '';
    this.refreshError = '';
    this.invalidate();
    await this.accountSession.cookies.flushStore();
  }

  private loadLogin(win: BrowserWindow): void {
    this.loginNeedsReload = false;
    this.error = '';
    void win.loadURL('https://www.youtube.com/').catch((error) => {
      // Redirecting or closing a window can abort loadURL without failing sign-in.
      if (
        win.isDestroyed() ||
        this.loginWindow !== win ||
        error?.code === 'ERR_ABORTED' ||
        error?.errno === -3
      )
        return;
      this.failLogin(win, 'initial-load');
    });
  }

  private failLogin(win: BrowserWindow, reason: string): void {
    if (win.isDestroyed() || this.loginWindow !== win) return;
    this.loginNeedsReload = true;
    this.error = 'Окно входа не загрузилось. Нажмите «Открыть окно», чтобы попробовать снова.';
    PlaybackLogger.warn('[YouTubeMusic:Account] Login window failed (' + reason + ')');
    this.onChange();
  }

  async connect(): Promise<YouTubeAccountStatus> {
    if (this.mutation) await this.mutation;
    // Recheck after import: simultaneous clicks must reuse one window.
    if (this.loginWindow && !this.loginWindow.isDestroyed()) {
      const win = this.loginWindow;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      if (this.loginNeedsReload) {
        for (const child of this.loginChildren) if (!child.isDestroyed()) child.destroy();
        this.loadLogin(win);
      } else {
        // A Google challenge may continue in a child window.
        const child = [...this.loginChildren].find((child) => !child.isDestroyed());
        if (child) {
          if (child.isMinimized()) child.restore();
          child.show();
          child.focus();
        }
      }
      PlaybackLogger.info('[YouTubeMusic:Account] Login window reopened');
      this.onChange();
      return this.snapshot();
    }
    this.error = '';
    const wasConnected = !!this.cookieHeader;
    const parent = this.getParent();
    const win = new BrowserWindow({
      title: 'YouTube — подключение аккаунта',
      width: 1000,
      height: 780,
      ...(parent && !parent.isDestroyed() ? { parent } : {}),
      autoHideMenuBar: true,
      webPreferences: {
        session: this.accountSession,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    });
    const children = new Set<BrowserWindow>();
    this.loginWindow = win;
    win.webContents.setAudioMuted(true);
    let returnedToYouTube = false;
    let enteredSignIn = false;
    const complete = () => {
      if (
        (wasConnected && !enteredSignIn) ||
        !this.cookieHeader ||
        win.isDestroyed() ||
        this.loginWindow !== win
      )
        return;
      if (returnedToYouTube) {
        this.error = '';
        this.refreshError = '';
        this.playerCache.clear();
        this.invalidate();
        PlaybackLogger.info('[YouTubeMusic:Account] Login completed');
        win.close();
        this.onConnected();
      }
    };
    this.completeLogin = complete;
    const guard = (window: BrowserWindow) => {
      const checkNavigation = (
        event: Electron.Event & { isMainFrame?: boolean },
        url: string,
        _isInPlace?: boolean,
        isMainFrame?: boolean,
      ) => {
        // will-redirect also fires for iframes; only the top-level page owns sign-in state.
        if ((isMainFrame ?? event.isMainFrame) === false) return;
        returnedToYouTube = false;
        const host = youtubeLoginHost(url);
        const allowed = allowedYouTubeLoginUrl(url);
        if (allowed && isYouTubeLoginAccountHost(host)) enteredSignIn = true;
        if (!allowed) {
          event.preventDefault();
          PlaybackLogger.warn(
            '[YouTubeMusic:Account] Login navigation blocked (host=' + youtubeLoginHost(url) + ')',
          );
          this.failLogin(win, 'blocked-navigation');
        }
      };
      window.webContents.on('will-navigate', checkNavigation);
      window.webContents.on('will-redirect', checkNavigation);
      window.webContents.setWindowOpenHandler(({ url }) =>
        allowedYouTubeLoginUrl(url)
          ? {
              action: 'allow',
              overrideBrowserWindowOptions: {
                parent: win,
                autoHideMenuBar: true,
                webPreferences: {
                  session: this.accountSession,
                  contextIsolation: true,
                  sandbox: true,
                  nodeIntegration: false,
                  webSecurity: true,
                },
              },
            }
          : { action: 'deny' },
      );
      window.webContents.on('did-create-window', (child) => {
        this.loginChildren.add(child);
        children.add(child);
        guard(child);
        child.on('closed', () => {
          this.loginChildren.delete(child);
          children.delete(child);
        });
      });
      window.webContents.on('did-navigate', (_event, url) => {
        const host = youtubeLoginHost(url);
        returnedToYouTube = host === 'www.youtube.com' || host === 'music.youtube.com';
        PlaybackLogger.info(
          '[YouTubeMusic:Account] Login navigation (host=' + youtubeLoginHost(url) + ')',
        );
        void this.refreshCookies()
          .then(complete)
          .catch(() => {});
      });
      window.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
        if (!isMainFrame) return;
        const host = youtubeLoginHost(url);
        returnedToYouTube = host === 'www.youtube.com' || host === 'music.youtube.com';
        void this.refreshCookies()
          .then(complete)
          .catch(() => {});
      });
      window.webContents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
        if (isMainFrame && code !== -3) this.failLogin(win, 'load-code=' + code);
      });
      window.webContents.on('render-process-gone', (_event, details) =>
        this.failLogin(win, 'renderer-' + details.reason),
      );
    };
    guard(win);
    win.on('closed', () => {
      if (this.loginWindow === win) {
        this.loginWindow = null;
        this.completeLogin = null;
        this.loginNeedsReload = false;
      }
      for (const child of children) if (!child.isDestroyed()) child.destroy();
      children.clear();
      void this.refreshCookies()
        .finally(() => this.onChange())
        .catch(() => {});
    });
    this.loadLogin(win);
    PlaybackLogger.info('[YouTubeMusic:Account] Login window opened');
    this.onChange();
    return this.snapshot();
  }
  async importSession(): Promise<YouTubeAccountStatus> {
    if (this.importRequest) return this.importRequest;
    const request = this.chooseAndImportSession();
    this.importRequest = request;
    try {
      return await request;
    } finally {
      if (this.importRequest === request) this.importRequest = null;
    }
  }

  private async chooseAndImportSession(): Promise<YouTubeAccountStatus> {
    try {
      const options = {
        title: 'Подключить сессию YouTube из браузера',
        properties: ['openFile'] as 'openFile'[],
        filters: [{ name: 'Сессия YouTube (Netscape или JSON)', extensions: ['txt', 'json'] }],
      };
      const parent = this.getParent();
      const selection = await (parent
        ? dialog.showOpenDialog(parent, options)
        : dialog.showOpenDialog(options));
      const file = selection.filePaths[0];
      if (selection.canceled || !file) return this.status();
      const epoch = this.epoch;
      if ((await fs.stat(file)).size > 256 * 1024)
        throw new Error('Экспортируйте cookies только для YouTube: файл слишком большой.');
      const cookies = parseYouTubeCookieFile(await fs.readFile(file, 'utf8'));

      // Playback may continue while the picker is open and the file is validated.
      while (this.mutation) await this.mutation;
      if (epoch !== this.epoch) return this.status();
      const work = Promise.resolve().then(() => this.applyImportedSession(cookies));
      this.mutation = work;
      try {
        return await work;
      } finally {
        if (this.mutation === work) this.mutation = null;
      }
    } catch (error) {
      // These errors come from our validator/file operations; never log file contents.
      this.error =
        error instanceof Error && /YouTube|cookies|сессии|списка/.test(error.message)
          ? error.message
          : 'Не удалось прочитать файл сессии YouTube.';
      this.onChange();
      return this.snapshot();
    }
  }

  private async replaceCookies(
    cookies: readonly (Omit<CookiesSetDetails, 'url'> & { hostOnly?: boolean })[],
  ): Promise<void> {
    await this.accountSession.clearStorageData({ storages: ['cookies'] });
    for (const {
      domain,
      hostOnly,
      path = '/',
      name,
      value,
      secure,
      httpOnly,
      sameSite,
      expirationDate,
    } of cookies) {
      const url = new URL('https://' + (domain || '.youtube.com').replace(/^\./, ''));
      url.pathname = path;
      await this.accountSession.cookies.set({
        url: url.href,
        domain: hostOnly ? undefined : domain,
        path,
        name,
        value,
        secure,
        httpOnly,
        sameSite,
        expirationDate,
      });
    }
  }

  private async applyImportedSession(
    cookies: YouTubeAccountCookie[],
  ): Promise<YouTubeAccountStatus> {
    this.closeLogin();
    // The clear affects the entire isolated partition, including cookies used by the login window.
    const previous = await this.accountSession.cookies.get({});
    let next: string;
    try {
      await this.replaceCookies(cookies);
      next = await this.readCookieHeader();
      if (!next) throw new Error('Chromium did not apply the imported YouTube cookies');
      await this.accountSession.cookies.flushStore();
    } catch {
      try {
        await this.replaceCookies(previous);
        await this.accountSession.cookies.flushStore();
      } catch {
        this.cookieHeader = await this.readCookieHeader().catch(() => '');
        this.invalidate();
        throw new Error('Не удалось импортировать сессию YouTube и восстановить прежние cookies.');
      }
      throw new Error('Не удалось сохранить сессию YouTube. Прежняя сессия восстановлена.');
    }
    this.cookieHeader = next;
    this.error = '';
    this.refreshError = '';
    this.playerCache.clear();
    this.invalidate();
    PlaybackLogger.info('[YouTubeMusic:Account] YouTube session imported');
    this.onConnected();
    return this.snapshot();
  }

  /** Rebuild playback state without deleting the signed-in browser's cookies. */
  async refresh(): Promise<YouTubeAccountStatus> {
    if (this.mutation) return this.mutation;
    const work = (async () => {
      try {
        await this.refreshCookies(true);
        if (!this.cookieHeader) return this.snapshot();
        this.error = '';
        this.invalidate();
        await this.resetCache();
        await this.accountSession.cookies.flushStore();
        PlaybackLogger.info(
          '[YouTubeMusic:Account] Refreshing playback session (cookies preserved)',
        );
        await this.getClient();
        this.refreshError = '';
        this.onChange();
        PlaybackLogger.info(
          '[YouTubeMusic:Account] Playback cache refreshed; no recording checked',
        );
      } catch (error) {
        const reason = accountAudioFailureReason(error);
        this.refreshError = getYouTubeAudioAccessError(error)
          ? 'YouTube всё ещё требует проверку. Откройте YouTube и завершите её или импортируйте новую сессию из браузера.'
          : reason === 'network' || getStreamResolveFailure(error)
            ? 'Не удалось обновить воспроизведение YouTube. Вход сохранён; проверьте соединение и попробуйте снова.'
            : 'Вход сохранён, но плеер не смог подготовить воспроизведение YouTube. Повторите попытку позже.';
        this.onChange();
        PlaybackLogger.warn(
          '[YouTubeMusic:Account] Playback session refresh failed (' +
            (getYouTubeAudioAccessError(error) || reason) +
            ')',
        );
      }
      return this.snapshot();
    })();
    this.mutation = work;
    try {
      return await work;
    } finally {
      if (this.mutation === work) this.mutation = null;
    }
  }

  async disconnect(): Promise<YouTubeAccountStatus> {
    while (this.mutation) await this.mutation;
    const work = Promise.resolve().then(async () => {
      this.cookieHeader = '';
      this.error = '';
      this.refreshError = '';
      this.closeLogin();
      this.invalidate();
      await this.accountSession.clearStorageData();
      await this.accountSession.clearCache();
      await this.accountSession.cookies.flushStore();
      PlaybackLogger.info('[YouTubeMusic:Account] Local YouTube session disconnected');
      this.onChange();
      return this.snapshot();
    });
    this.mutation = work;
    try {
      return await work;
    } finally {
      if (this.mutation === work) this.mutation = null;
    }
  }

  private closeLogin(): void {
    if (this.loginWindow && !this.loginWindow.isDestroyed()) this.loginWindow.destroy();
    this.loginWindow = null;
    this.completeLogin = null;
    this.loginNeedsReload = false;
    for (const child of this.loginChildren) if (!child.isDestroyed()) child.destroy();
    this.loginChildren.clear();
  }

  /** Clear bootstrap and browser HTTP caches, keeping account cookies and credentials intact. */
  async resetCache(): Promise<void> {
    this.clientRequest = null;
    this.playerCache.clear();
    await this.accountSession.clearCache();
    await this.accountSession.clearStorageData({ storages: ['cachestorage'] });
    await this.accountSession.forceReloadProxyConfig();
  }

  protected fetchForAccount(url: string, init?: RequestInit): Promise<Response> {
    return electronFetch(url, init, this.accountSession);
  }

  protected recoverAccountDelivery(): Promise<unknown> {
    return Promise.all([
      this.accountSession.clearCache(),
      this.accountSession.forceReloadProxyConfig(),
    ]);
  }

  protected evaluateCipher(code: string): Promise<Record<string, unknown>> {
    const execute = async () => {
      if (code.length > 2 * 1024 * 1024) throw new Error('YouTube player script too large');
      const sandbox = session.fromPartition('youtube-cipher-sandbox');
      sandbox.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: details.url !== 'about:blank' }),
      );
      sandbox.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      sandbox.setPermissionCheckHandler(() => false);
      const win = new BrowserWindow({
        show: false,
        webPreferences: {
          session: sandbox,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          backgroundThrottling: false,
        },
      });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (event, url) => {
        if (url !== 'about:blank') event.preventDefault();
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          (async () => {
            await win.loadURL('about:blank');
            return win.webContents.executeJavaScript(
              'new Function(' + JSON.stringify(code) + ')()',
            );
          })(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('YouTube signature timed out')), 3000);
          }),
        ]);
        if (!result || typeof result !== 'object')
          throw new Error('Invalid YouTube signature result');
        return result as Record<string, unknown>;
      } finally {
        if (timer) clearTimeout(timer);
        if (!win.isDestroyed()) win.destroy();
      }
    };
    const request = this.cipherQueue.then(execute);
    this.cipherQueue = request.catch(() => {});
    return request;
  }

  dispose(): void {
    if (this.cookieTimer) clearTimeout(this.cookieTimer);
    this.closeLogin();
  }
}
