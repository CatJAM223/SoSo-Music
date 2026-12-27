import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../..', import.meta.url));
if (process.platform !== 'win32') throw new Error('The WebView2 smoke test runs on Windows.');
const { NativeLibrary } = createRequire(import.meta.url)(
  '../../build/tauri/runtime/library-db.node',
);
for (const method of ['run', 'mutate', 'migrate', 'backup', 'query'])
  assert.equal(method in NativeLibrary.prototype, false, 'Unexpected fixture method: ' + method);
assert.throws(() => new NativeLibrary(':memory:', false), /read-only/);
const binary = path.join(root, 'src-tauri/target/debug/soso-music.exe');
await fs.access(binary);
const scratch = path.join(root, 'scratch');
await fs.mkdir(scratch, { recursive: true });
const profile = await fs.mkdtemp(path.join(scratch, 'tauri-smoke-'));
const listener = net.createServer();
await new Promise((resolve, reject) =>
  listener.once('error', reject).listen(0, '127.0.0.1', resolve),
);
const { port } = listener.address();
await new Promise((resolve) => listener.close(resolve));

const app = spawn(binary, [], {
  cwd: root,
  env: {
    ...process.env,
    SOSO_TAURI_PROFILE: profile,
    SOSO_TAURI_RUNTIME_DIR: path.join(root, 'build/tauri/runtime'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`,
  },
  stdio: 'inherit',
  windowsHide: true,
});
let launchError;
app.once('error', (error) => {
  launchError = error;
});
let browser;
try {
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    if (app.exitCode !== null)
      throw new Error(`Tauri exited before WebView2 was ready (${app.exitCode})`);
    const version = await fetch(origin + '/json/version').catch(() => null);
    if (version?.ok) {
      browser = await chromium.connectOverCDP(origin, { timeout: 5000 });
      break;
    }
    await sleep(200);
  }
  assert.ok(browser, 'The built Tauri application did not open its WebView2 endpoint');
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? (await context.waitForEvent('page', { timeout: 5000 }));
  await page.waitForFunction(
    () => window.desktopAPI && !document.querySelector('#app-preloader'),
    undefined,
    { timeout: 15000 },
  );
  const result = await page.evaluate(async () => {
    await window.desktopAPI.setInterfaceLanguage('en');
    const playlist = await window.desktopAPI.createPlaylist('WebView smoke test');
    const playlists = await window.desktopAPI.getPlaylists();
    const library = await window.desktopAPI.getLibraryStats();
    await window.desktopAPI.toggleLikeTrack({
      deezer_id: 'sc_12345678',
      title: 'Saved track',
      artist: 'Smoke test',
      source: 'soundcloud',
    });
    const taste = await window.desktopAPI.getTasteProfile();
    const compact = await window.desktopAPI.getTasteProfile(false, true);
    const offline = await window.desktopAPI.offlineStorage.keys();
    const genres = await window.desktopAPI.getLibraryTaste();
    return {
      playlist,
      exists: playlists.some((item) => item.name === 'WebView smoke test'),
      library,
      likedTracks: taste.likes.map((track) => track.deezer_id),
      compact: [
        compact.likes.length,
        compact.familiarNames,
        compact.waveSeeds.map((track) => track.id),
      ],
      offline,
      genreTracks: genres.totalTracks,
    };
  });
  assert.ok(result.playlist);
  assert.equal(result.exists, true);
  assert.equal(result.library.playlists, 1);
  assert.deepEqual(result.likedTracks, ['sc_12345678']);
  assert.deepEqual(result.compact, [0, ['Smoke test'], ['sc_12345678']]);
  assert.deepEqual(result.offline, []);
  assert.equal(result.genreTracks, 1);
  console.log('TAURI_WEBVIEW_OK: real renderer, native SQLite and sidecar taste queries');
} finally {
  await browser?.close().catch(() => {});
  if (app.pid && app.exitCode === null) {
    try {
      execFileSync('taskkill.exe', ['/pid', String(app.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {}
  }
  await fs.rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
