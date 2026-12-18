import fs from 'node:fs';
import path from 'node:path';
import { preparePlaybackLog } from '../../../shared/utils/playbackLogSanitizer.ts';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const events = new Set(
  (
    'Buffering DecoderStall Error HLS Load Normalization Playing Progressive Resumed Route Stalled ' +
    'Statistics Playback Search Quality Recovery Format Formats HTTP Identity Cache Click Request ' +
    'Resolve Stream Batch Compute Refresh Skip Start Account AccountAudio AccountBootstrap ' +
    'AccountFormats AccountRecovery AccountRoute AccountTV AccountWatch API AudioRoute MediaProbe ' +
    'Session Timing VideoRoute'
  ).split(' '),
);

// Keep the report:playback JSON format without serializing the original metadata.
function qualitySummary(record: Record<string, unknown>): string {
  const pick = (key: string, allowed: string[], fallback?: string) => {
    const value = record[key];
    return typeof value === 'string' && allowed.includes(value) ? value : fallback;
  };
  const ms = (value: unknown) =>
    typeof value === 'number' && value >= 0 && value <= 86400000 ? Math.round(value) : undefined;
  const event = pick('event', [
    'playback-attempt',
    'playback-outcome',
    'playback-interruption',
    'playback-buffering',
    'playback-recovery',
  ]);
  if (!event) return '[Playback:Quality]';
  return (
    '[Playback:Quality] | ' +
    JSON.stringify({
      event,
      source: pick('source', ['youtube', 'soundcloud', 'deezer'], 'unknown'),
      outcome: pick('outcome', ['started', 'failed', 'cancelled']),
      recoveryOutcome: pick('recoveryOutcome', ['started', 'recovered', 'failed', 'cancelled']),
      reason: pick('reason', [
        'network',
        'timeout',
        'provider',
        'rate-limit',
        'unavailable',
        'consecutive-errors',
        'decoder-stall',
        'sign-in-required',
        'verification-required',
        'age-restricted',
        'account-stream-unavailable',
        'play-rejected',
      ]),
      automaticRetry: record.automaticRetry === true,
      elapsedMs: ms(record.elapsedMs),
      durationMs: ms(record.durationMs),
    })
  );
}

// Persist diagnostic categories and measurements only. Free text can contain
// search terms, listening history, local paths and opaque provider credentials.
function diagnosticSummary(message: string, meta: unknown): string {
  const category = message.match(
    /^\[(AudioPlayer|Track|Playback|Wave|Clip|Import|Snippet|YouTubeMusic|SoundCloud|Aggregator|Last\.fm)(?::([a-zA-Z]+))?\]/,
  );
  const fields = [
    category && (!category[2] || events.has(category[2])) ? category[0] : '[Playback]',
  ];
  const status = message.match(/\b(?:HTTP\s*|status=)([1-5]\d{2})\b/i);
  if (status) fields.push('http=' + status[1]);
  const duration = message.match(/\b(\d{1,7})ms\b/);
  if (duration) fields.push('elapsedMs=' + duration[1]);
  if (meta && typeof meta === 'object') {
    const record = meta as Record<string, unknown>;
    if (category?.[0] === '[Playback:Quality]') return qualitySummary(record);
    for (const key of ['elapsedMs', 'durationMs', 'latencyMs', 'readyState', 'code']) {
      const value = record[key];
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 86400000)
        fields.push(key + '=' + value);
    }
    for (const key of ['source', 'delivery']) {
      const value = record[key];
      if (
        typeof value === 'string' &&
        ['youtube', 'soundcloud', 'deezer', 'hls', 'progressive', 'local-cache'].includes(value)
      )
        fields.push(key + '=' + value);
    }
  }
  return fields.join(' ');
}

export class PlaybackLogger {
  private static profile: string | undefined;
  private static logFilePath: string | null = null;
  private static workspaceLogPath: string | null = null;
  private static recentLogs: string[] = [];
  private static MAX_RECENT_LOGS = 150;
  private static pendingLines: string[] = [];
  private static pendingBytes = 0;
  private static flushTimer: ReturnType<typeof setTimeout> | null = null;
  private static shutdownRegistered = false;
  private static MAX_FILE_SIZE_BYTES = 1 * 1024 * 1024; // 1MB per file (max 2MB total with .old.log)

  private static privateMode = false;

  public static useProfile(directory: string, privateMode = false): void {
    this.profile = directory;
    this.privateMode = privateMode;
  }

  private static initPaths(): void {
    if (this.logFilePath) return;

    try {
      // 1. User Data Directory (standard production log location)
      const userData =
        this.profile ??
        (process.env.APPDATA
          ? path.join(process.env.APPDATA, 'soso-music')
          : path.join(process.cwd(), 'appData'));
      const logsDir = path.join(userData, 'logs');
      if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
      }
      this.logFilePath = path.join(logsDir, 'playback.log');

      // Packaged apps write only to their private user-data folder.
      if (!this.profile) {
        const cwdLogsDir = path.join(process.cwd(), 'logs');
        if (!fs.existsSync(cwdLogsDir)) fs.mkdirSync(cwdLogsDir, { recursive: true });
        this.workspaceLogPath = path.join(cwdLogsDir, 'playback.log');
      }
      if (!this.shutdownRegistered) {
        this.shutdownRegistered = true;
        process.once('exit', () => this.flush());
      }
    } catch (e) {
      console.warn('[PlaybackLogger] Failed to init log directory:', e);
    }
  }

  private static rotateFileIfNeeded(filePath: string, incomingBytes = 0): void {
    try {
      if (!fs.existsSync(filePath)) return;
      const stats = fs.statSync(filePath);
      if (stats.size > 0 && stats.size + incomingBytes >= this.MAX_FILE_SIZE_BYTES) {
        const ext = path.extname(filePath);
        const base = path.basename(filePath, ext);
        const dir = path.dirname(filePath);
        const rotatedPath = path.join(dir, `${base}.old${ext}`);

        try {
          if (fs.existsSync(rotatedPath)) {
            fs.unlinkSync(rotatedPath);
          }
          fs.renameSync(filePath, rotatedPath);
        } catch {
          // If rename fails (e.g. file lock on Windows), truncate in place
          fs.writeFileSync(filePath, '', 'utf8');
        }

        const header = `--- Log rotated at ${new Date().toISOString()} ---\n`;
        fs.writeFileSync(filePath, header, 'utf8');
      }
    } catch {
      // Non-fatal
    }
  }

  private static writeToFiles(line: string): void {
    this.initPaths();
    this.recentLogs.push(line);
    if (this.recentLogs.length > this.MAX_RECENT_LOGS) this.recentLogs.shift();
    this.pendingLines.push(line);
    this.pendingBytes += Buffer.byteLength(line, 'utf8') + 1;
    // One bounded append per batch rather than stat+append for every API event.
    if (this.pendingBytes >= 64 * 1024) this.flush();
    else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), 100);
      this.flushTimer.unref?.();
    }
  }

  public static flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.pendingLines.length) return;
    const batch = this.pendingLines.join('\n') + '\n';
    this.pendingLines = [];
    this.pendingBytes = 0;
    const destinations = new Set(
      [this.workspaceLogPath, this.logFilePath].filter(Boolean) as string[],
    );
    for (const filePath of destinations) {
      try {
        this.rotateFileIfNeeded(filePath, Buffer.byteLength(batch, 'utf8'));
        fs.appendFileSync(filePath, batch, 'utf8');
      } catch {
        /* Diagnostics must never stop playback. */
      }
    }
  }

  public static log(level: LogLevel, message: string, meta?: unknown): void {
    if (this.privateMode) return;
    const safe = preparePlaybackLog(level, message, meta);
    const detail = this.profile
      ? diagnosticSummary(safe.message, safe.meta)
      : safe.message + safe.suffix;
    const formatted = '[' + new Date().toISOString() + '] [' + safe.level + '] ' + detail;
    if (safe.level === 'ERROR') console.error(formatted);
    else if (safe.level === 'WARN') console.warn(formatted);
    else console.log(formatted);
    this.writeToFiles(formatted);
    if (safe.level === 'ERROR') this.flush();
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

  public static getRecentLogs(limit: number = 50): string[] {
    const count = Number.isFinite(limit)
      ? Math.max(0, Math.min(Math.floor(limit), this.MAX_RECENT_LOGS))
      : 50;
    return count ? this.recentLogs.slice(-count) : [];
  }

  public static getLogFilePath(): string {
    this.initPaths();
    this.flush();
    return this.logFilePath || this.workspaceLogPath || '';
  }
}
