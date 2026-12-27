import { stripModuleImports } from './helpers/sourceInspection.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import {
  preparePlaybackLog,
  sanitizePlaybackText,
} from '../src/shared/utils/playbackLogSanitizer.ts';
import { PlaybackLogger as MainLogger } from '../src/desktop/main/services/playbackLogger.ts';
import { PlaybackLogger as RendererLogger } from '../src/shared/services/playbackLogger.ts';

function quiet(t) {
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, () => {});
}
function mainFixture(t) {
  quiet(t);
  MainLogger.flush();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soso-log-audit-'));
  const previous = {
    logFilePath: MainLogger.logFilePath,
    workspaceLogPath: MainLogger.workspaceLogPath,
  };
  MainLogger.logFilePath = path.join(dir, 'playback.log');
  MainLogger.workspaceLogPath = null;
  t.after(() => {
    MainLogger.flush();
    Object.assign(MainLogger, previous);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return MainLogger.logFilePath;
}

test('Playback logs redact credentials in messages, nested metadata and signed URLs before IPC', (t) => {
  quiet(t);
  const previous = globalThis.window;
  const forwarded = [];
  globalThis.window = { desktopAPI: { logPlaybackEvent: (...args) => forwarded.push(args) } };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  RendererLogger.warn(
    'failure https://user:pass@rr1.googlevideo.com/videoplayback?token=url-secret&itag=140',
    {
      cookie: 'SID=cookie-secret',
      nested: { access_token: 'access-secret', Authorization: 'Bearer auth-secret' },
      error: new Error('HTTP403 https://cdn.test/audio?sig=error-secret'),
      code: 403,
      trackId: 'yt_recording',
    },
  );
  const emitted = JSON.stringify(forwarded);
  const recent = JSON.stringify(console.warn.mock.calls.at(-1).arguments);
  for (const secret of [
    'url-secret',
    'cookie-secret',
    'access-secret',
    'auth-secret',
    'error-secret',
    'user:pass',
  ]) {
    assert.ok(!emitted.includes(secret), secret);
    assert.ok(!recent.includes(secret), secret);
  }
  assert.match(emitted, /itag=140/);
  assert.match(recent, /HTTP403/);
  assert.match(recent, /yt_recording/);
});

test('Playback metadata is bounded, handles circular errors and cannot forge extra log lines', () => {
  const cycle = { code: 403, message: 'Denied' };
  cycle.self = cycle;
  const safe = preparePlaybackLog('warn', 'first\n[ERROR] forged', cycle);
  assert.equal(safe.level, 'WARN');
  assert.ok(!safe.message.includes('\n'));
  assert.match(safe.suffix, /circular/);
  const huge = preparePlaybackLog('invalid', 'x'.repeat(9000), Array(1000).fill('x'.repeat(9000)));
  assert.equal(huge.level, 'INFO');
  assert.ok(huge.message.length <= 2000);
  assert.ok(huge.suffix.length <= 6003);
  assert.equal(sanitizePlaybackText('Authorization: Bearer secret'), '[redacted-credentials]');
  assert.ok(!sanitizePlaybackText('{"access_token":"raw-secret"}').includes('raw-secret'));
  assert.ok(!sanitizePlaybackText('{"cookie":"raw-cookie"}').includes('raw-cookie'));
});

test('Main logging batches 100 provider events into one append and flushes errors immediately', (t) => {
  const logPath = mainFixture(t);
  let writes = 0;
  const append = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (...args) => {
    writes++;
    return append(...args);
  });
  for (let i = 0; i < 100; i++) MainLogger.info('[Wave:Candidate] candidate=' + i);
  assert.equal(writes, 0);
  MainLogger.flush();
  assert.equal(writes, 1);
  assert.equal(fs.readFileSync(logPath, 'utf8').trim().split('\n').length, 100);
  MainLogger.error('[Wave:Failure] failed');
  assert.equal(writes, 2);
  assert.match(fs.readFileSync(logPath, 'utf8'), /Wave:Failure/);
});

test('Main log batches have a byte cap and release pending lines after flush', (t) => {
  const logPath = mainFixture(t);
  for (let i = 0; i < 500; i++) MainLogger.debug('[Wave:Candidate] ' + i + ' ' + 'x'.repeat(1990));
  assert.ok(MainLogger.pendingBytes < 64 * 1024);
  MainLogger.flush();
  assert.deepEqual(MainLogger.pendingLines, []);
  assert.equal(MainLogger.pendingBytes, 0);
  assert.ok(fs.statSync(logPath).size < 1100000);
});

test('Main logger sanitizes direct provider logs as well as renderer logs', (t) => {
  const logPath = mainFixture(t);
  MainLogger.warn('network https://cdn.test/stream?signature=hidden-secret', {
    refresh_token: 'hidden-token',
    code: 403,
  });
  const opened = MainLogger.getLogFilePath();
  assert.equal(opened, logPath);
  const log = fs.readFileSync(logPath, 'utf8');
  assert.ok(!log.includes('hidden-secret'));
  assert.ok(!log.includes('hidden-token'));
  assert.match(log, /403/);
});

test('Packaged logger writes only to user data and flushes remaining events on process exit', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soso-logger-packaged-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const userData = path.join(dir, 'user-data');
  let onQuit;
  let source = fs.readFileSync(
    new URL('../src/desktop/main/services/playbackLogger.ts', import.meta.url),
    'utf8',
  );
  source = stripTypeScriptTypes(
    stripModuleImports(source).replace('export class PlaybackLogger', 'class PlaybackLogger'),
  );
  const context = {
    fs,
    path,
    preparePlaybackLog,
    process: {
      cwd: () => dir,
      once(name, callback) {
        assert.equal(name, 'exit');
        onQuit = callback;
      },
    },
    console: { log() {}, warn() {}, error() {} },
    Buffer,
    setTimeout,
    clearTimeout,
  };
  const logger = vm.runInNewContext(source + '\nPlaybackLogger;', context);
  logger.useProfile(userData);
  logger.debug('[YouTubeMusic:AccountTV] private-id', { direct: 23, cipher: 0 });
  logger.debug('[YouTubeMusic:AccountTV]', { reason: 'direct-fallback' });
  logger.warn('[YouTubeMusic:Account]', { reason: 'no-supported-audio' });
  logger.debug('[YouTubeMusic:AccountTV]', {
    direct: -1,
    cipher: 'private-key',
    reason: 'private-id',
  });
  logger.info('[Wave:Start] private-title HTTP 403 after 525ms', {
    artist: 'private-artist',
    trackId: 'private-id',
    arbitrary: 'private-value',
    delivery: 'hls',
  });
  logger.info('[Wave:Batch]', {
    mood: 'chill',
    reason: 'refill',
    status: 'ready',
    source: 'all',
    fetched: 6,
    accepted: 5,
    youtube: 2,
    soundcloud: 3,
    reserve: 2,
    elapsedMs: 456,
    artist: 'private-artist',
  });
  logger.info('[Wave:Batch]', { mood: 'private-input', reason: 'private-input', reserve: -1 });
  for (const event of ['selected', 'started'])
    logger.info('[Wave:Quality]', {
      event,
      schema: 1,
      ranker: 'rust-sequence-v5',
      mood: 'chill',
      method: 'genre',
      recommendationId: 'private-recommendation',
      recordingId: 'private-recording',
      episodeId: 'private-episode',
      artistKey: 'private-name',
      firstStartMs: 1234,
      artist: 'private-credit',
      extra: 'private-extra',
    });
  logger.info('[Playback:Quality]', {
    event: 'playback-outcome',
    outcome: 'started',
    source: 'youtube',
    elapsedMs: 503,
    trackId: 'private-id',
    reason: 'private-reason',
  });
  assert.equal(fs.existsSync(path.join(dir, 'logs')), false);
  onQuit();
  const file = path.join(userData, 'logs', 'playback.log');
  const saved = fs.readFileSync(file, 'utf8');
  assert.match(saved, /\[YouTubeMusic:AccountTV\] direct=23 cipher=0/);
  assert.match(saved, /\[YouTubeMusic:AccountTV\] reason=direct-fallback/);
  assert.match(saved, /\[YouTubeMusic:Account\] reason=no-supported-audio/);
  assert.doesNotMatch(saved, /direct=-1/);
  assert.match(saved, /\[Wave:Start\] http=403 elapsedMs=525 delivery=hls/);
  assert.match(
    saved,
    /\[Wave:Batch\] source=all reason=refill mood=chill status=ready fetched=6 accepted=5 youtube=2 soundcloud=3 reserve=2 elapsedMs=456/,
  );
  assert.doesNotMatch(saved, /reserve=-1/);
  assert.doesNotMatch(saved, /private-/);
  const waveRows = saved
    .split('\n')
    .filter((line) => line.includes('[Wave:Quality] | '))
    .map((line) => JSON.parse(line.split(' | ')[1]));
  assert.equal(waveRows.length, 2);
  assert.ok(waveRows[0].episodeId);
  assert.equal(waveRows[0].episodeId, waveRows[1].episodeId);
  assert.equal(waveRows[1].firstStartMs, 1234);
  const quality = JSON.parse(saved.split('[Playback:Quality] | ')[1]);
  assert.equal(quality.event, 'playback-outcome');
  assert.equal(quality.elapsedMs, 503);
  assert.equal(quality.source, 'youtube');
  logger.useProfile(userData, true);
  logger.error('[Track:Request] private-song');
  onQuit();
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
});

test('Playback log redaction covers profile paths, pairing data and standalone credentials', () => {
  const safe = preparePlaybackLog(
    'warn',
    'SM2|https://192.168.1.2:3000|hidden-code|hidden-fingerprint Bearer hidden-value user@hidden.test ' +
      'apiKey=hidden-key https://host.test/hidden-path C:\\Users\\hidden-user\\Music',
    { lastFmApiKey: 'hidden-key', data: { sessionId: 'hidden-session', email: 'hidden-email' } },
  );
  assert.doesNotMatch(JSON.stringify(safe), /hidden|192\.168|SM2/);
});
