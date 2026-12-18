import { preparePlaybackLog } from '../utils/playbackLogSanitizer.ts';
export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export class PlaybackLogger {
  private static recentLogs: string[] = [];
  private static MAX_RECENT = 100;

  public static log(level: LogLevel, message: string, meta?: unknown): void {
    if ('__SOSO_PRIVATE_MODE__' in globalThis) return;
    const safe = preparePlaybackLog(level, message, meta);
    level = safe.level;
    message = safe.message;
    meta = safe.meta;
    const timestamp = new Date().toISOString();
    const formatted = `[${timestamp}] [${level}] ${message}${safe.suffix}`;

    this.recentLogs.push(formatted);
    if (this.recentLogs.length > this.MAX_RECENT) {
      this.recentLogs.shift();
    }

    // Forward to the desktop services process to persist in logs/playback.log
    if (typeof window !== 'undefined' && window.desktopAPI?.logPlaybackEvent) {
      try {
        window.desktopAPI.logPlaybackEvent(level, message, meta);
      } catch (e) {
        // Silently catch IPC issues
      }
    }

    // Console output in renderer
    if (level === 'ERROR') {
      console.error(`[Playback] ${message}`, meta || '');
    } else if (level === 'WARN') {
      console.warn(`[Playback] ${message}`, meta || '');
    } else {
      console.log(`[Playback] ${message}`, meta || '');
    }
  }

  public static info(message: string, meta?: unknown): void {
    this.log('INFO', message, meta);
  }

  public static warn(message: string, meta?: unknown): void {
    this.log('WARN', message, meta);
  }

  public static error(message: string, meta?: unknown): void {
    this.log('ERROR', message, meta);
  }

  public static debug(message: string, meta?: unknown): void {
    this.log('DEBUG', message, meta);
  }

  public static getRecentLogs(): string[] {
    return [...this.recentLogs];
  }
}
