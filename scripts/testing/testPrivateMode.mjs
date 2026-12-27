import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { seedPlayback, verifyDesktopRecovery } from './desktopRecoveryProbe.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const binary = path.join(root, 'scratch/private-probe.exe');
const recovery = process.argv.includes('--recovery');
await fs.access(binary);
if (process.platform !== 'win32') throw Error('Windows WebView2 required');
const running = execFileSync('tasklist.exe', ['/fi', 'IMAGENAME eq private-probe.exe', '/nh']);
if (/private-probe\.exe/i.test(running.toString()))
  throw Error('A private mode test is already running');
const profile = await fs.mkdtemp(path.join(root, 'scratch/private-probe-'));
const logfile = path.join(profile, 'logs/playback.log');
const webViewHosts = new Set(['nav-edge.smartscreen.microsoft.com', 'config.edge.skype.com']);

function silentWav() {
  const data = Buffer.alloc(1600 + 44);
  data.write('RIFF');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(8000, 24);
  data.writeUInt32LE(16000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(data.length - 44, 40);
  return data;
}
const readLog = () =>
  fs.readFile(logfile, 'utf8').catch((e) => {
    if (e.code === 'ENOENT') return '';
    throw e;
  });

async function listen(server) {
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  return server.address().port;
}

async function probe(active) {
  // This loopback proxy never forwards, decrypts or records payloads.
  const domains = new Set();
  const proxy = http.createServer((req, res) => {
    domains.add(req.headers.host?.split(':')[0]);
    res.writeHead(502).end();
  });
  proxy.on('connect', (req, socket) => {
    domains.add(req.url.split(':')[0]);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  const address = 'http://127.0.0.1:' + (await listen(proxy));
  const listener = net.createServer();
  const port = await listen(listener);
  await new Promise((resolve) => listener.close(resolve));
  const oldLog = await readLog();
  const child = spawn(binary, [], {
    cwd: root,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      SOSO_TAURI_PROFILE: profile,
      SOSO_TAURI_RUNTIME_DIR: path.join(root, 'build/tauri/runtime'),
      HTTP_PROXY: address,
      HTTPS_PROXY: address,
      ALL_PROXY: address,
      NO_PROXY: '127.0.0.1,localhost,::1',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        '--remote-debugging-address=127.0.0.1 --remote-debugging-port=' +
        port +
        ' --proxy-server=' +
        address +
        ' --disable-quic',
    },
  });
  let browser;
  try {
    const origin = 'http://127.0.0.1:' + port;
    for (let i = 0; i < 100; i++) {
      assert.equal(child.exitCode, null, 'Player stopped during startup');
      if ((await fetch(origin + '/json/version').catch(() => null))?.ok) {
        browser = await chromium.connectOverCDP(origin, { timeout: 5000 });
        break;
      }
      await sleep(200);
    }
    assert.ok(browser, 'WebView2 unavailable');
    const context = browser.contexts()[0];
    let page;
    for (let i = 0; i < 80 && !page; i++) {
      page = context.pages().find((candidate) => {
        const url = new URL(candidate.url());
        return url.hostname === 'tauri.localhost' && !['#/widget', '#/overlay'].includes(url.hash);
      });
      if (!page) await sleep(100);
    }
    assert.ok(page, 'Main player window unavailable');
    page.setDefaultTimeout(12000);
    await page.waitForFunction(
      () => window.desktopAPI && !document.querySelector('#app-preloader'),
    );
    assert.deepEqual(await page.evaluate(() => window.desktopAPI.getPrivateMode()), {
      active,
      enabled: active,
    });
    // A background launch must finish painting without a click or focus event.
    await page.waitForFunction(() => {
      const bar = document.querySelector('.soso-player-bar');
      const view = document.querySelector('.soso-view-enter');
      if (!bar || !view) return false;
      const rect = bar.getBoundingClientRect();
      return (
        rect.height > 0 &&
        Math.abs(rect.bottom - innerHeight) <= 1 &&
        getComputedStyle(bar).opacity === '1' &&
        getComputedStyle(view).opacity === '1'
      );
    });
    const onboarding = page.locator('.onboarding-panel .settings-close');
    if (await onboarding.isVisible()) await onboarding.click();
    if (recovery && !active) await seedPlayback(page);
    if (recovery && active) {
      await verifyDesktopRecovery(page, binary, root, profile);
    }
    await page.locator('[data-tour="settings-nav"]').click();
    const toggle = page.locator('.settings-overview [role=switch]');
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), String(active));
    await page.locator('.settings-tabs button').last().click();
    await page.locator('.settings-about').waitFor();
    assert.equal(await page.locator('.settings-about [role=switch]').count(), 0);
    assert.equal(await page.locator('.settings-about button.settings-action').isDisabled(), active);
    await page.locator('.settings-tabs button').first().click();
    await sleep(7000);
    console.log(active ? 'private startup' : 'regular startup', [...domains].sort());
    if (!active) {
      assert.ok(domains.has('api.github.com'), 'Proxy did not observe the usual update check');
      await page.evaluate(() => window.desktopAPI.createPlaylist('Test only'));
    } else {
      const id = randomUUID() + '.wav';
      await fs.mkdir(path.join(profile, 'offline-audio'), { recursive: true });
      await fs.writeFile(path.join(profile, 'offline-audio', id), silentWav());
      const result = await page.evaluate(async (id) => {
        const api = window.desktopAPI;
        const rejected = async (fn) => {
          try {
            await fn();
            return false;
          } catch {
            return true;
          }
        };
        const blocked = await Promise.all([
          rejected(() => api.checkAppUpdates()),
          rejected(() => api.startLanSync()),
          rejected(() => api.getFullStreamUrl({ id: 'yt_test' })),
          rejected(() => fetch('https://probe.invalid/')),
        ]);
        await api.warmYouTubePlayback();
        const song = { title: 'Тест', artist: 'Fixture' };
        const musicExtras = await Promise.all([api.getChords(song), api.getSongsterrTab(song)]);
        const media = new Audio();
        // Match createPlayerAudio: the local server checks the WebView origin.
        media.crossOrigin = 'anonymous';
        media.src = window.__SOSO_MEDIA_ORIGIN__ + '/file/offline/' + id;
        media.muted = true;
        const played = await Promise.race([
          new Promise((resolve, reject) => {
            media.onended = () => resolve(media.currentTime > 0);
            media.onerror = () => reject(Error('Local audio unavailable: ' + media.error?.code));
            media.play().catch(reject);
          }),
          new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
        ]);
        return {
          blocked,
          musicExtras,
          playlists: (await api.getPlaylists()).map((item) => item.name),
          tracks: (await api.getLibraryTaste()).totalTracks,
          played,
        };
      }, id);
      assert.deepEqual(result, {
        blocked: [true, true, true, true],
        musicExtras: [null, null],
        playlists: ['Test only'],
        tracks: 0,
        played: true,
      });
    }
    await page.evaluate(() =>
      window.desktopAPI.logPlaybackEvent('ERROR', '[Track:Click] hidden-song', {
        title: 'hidden-song',
        apiKey: 'hidden-key',
      }),
    );
    await sleep(500);
    const log = await readLog();
    assert.doesNotMatch(log, /hidden-song|hidden-key/);
    if (active) assert.equal(log, oldLog);
    else assert.match(log, /\[Track:Click\]/);
    await toggle.click();
    await page.waitForFunction(
      () => document.querySelector('.settings-overview [role=status]')?.textContent?.length > 0,
    );
    assert.deepEqual(await page.evaluate(() => window.desktopAPI.getPrivateMode()), {
      active,
      enabled: !active,
    });
    if (active) {
      console.log('Private after playback and active checks', [...domains].sort());
      assert.deepEqual(
        [...domains].filter((domain) => !webViewHosts.has(domain)),
        [],
      );
    }
  } finally {
    await browser?.close().catch(() => {});
    if (child.pid && child.exitCode === null) {
      try {
        execFileSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {}
    }
    proxy.closeAllConnections();
    proxy.close();
    await sleep(750);
  }
}

try {
  await probe(false);
  await probe(true);
  console.log(
    'Private mode, settings, media, log filtering and committed playlist recovery passed',
  );
} finally {
  await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
