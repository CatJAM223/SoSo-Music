import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function seedPlayback(page) {
  await page.evaluate(() => {
    const track = {
      id: 'sc_54321',
      title: 'Saved session · Проверка длинного названия трека',
      artist: { name: 'Fixture Artist' },
      album: { title: 'Album' },
      duration: 180,
      source: 'soundcloud',
    };
    localStorage.setItem(
      'soso_playback_session_v1',
      JSON.stringify({
        version: 1,
        track,
        queue: [track],
        queueIndex: 0,
        position: 98,
        repeatMode: 'off',
        isShuffle: false,
      }),
    );
  });
  await page.reload();
  await checkPlayer(page);
  await sleep(2500);
}

async function checkPlayer(page) {
  await page
    .locator('.soso-player-bar .player-track')
    .filter({ hasText: 'Saved session' })
    .waitFor();
  const state = await page.evaluate(() => {
    const bar = document.querySelector('.soso-player-bar');
    const rect = bar.getBoundingClientRect();
    const play = bar.querySelector('.soso-transport-play');
    const center = play.getBoundingClientRect();
    return {
      position: bar.querySelector('.soso-timeline').getAttribute('aria-valuenow'),
      control: play.getAttribute('aria-label'),
      opacity: getComputedStyle(bar).opacity,
      bottom: innerHeight - rect.bottom,
      offset: center.left + center.width / 2 - innerWidth / 2,
      overflow: document.documentElement.scrollWidth - innerWidth,
      clipped: [...bar.querySelectorAll('button,[role=slider]')]
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return (
            r.width &&
            (r.left < -1 ||
              r.right > innerWidth + 1 ||
              r.bottom > innerHeight + 1 ||
              r.top < rect.top - 1)
          );
        })
        .map((e) => e.getAttribute('aria-label')),
    };
  });
  assert.equal(state.position, '98');
  assert.match(state.control, /Воспроизвести|Play/i);
  assert.equal(state.opacity, '1');
  assert.ok(
    Math.abs(state.bottom) <= 1 && Math.abs(state.offset) <= 1 && state.overflow <= 1,
    JSON.stringify(state),
  );
  assert.deepEqual(state.clipped, []);
}

export async function verifyDesktopRecovery(page, binary, root, profile) {
  await page.screenshot({ path: path.join(root, 'scratch', 'desktop-recovery.png') });
  await checkPlayer(page);
  console.log('SAVED_TRACK_OK');
  const session = await page.context().newCDPSession(page);
  await page.evaluate(() => window.desktopAPI.closeWindow());
  assert.equal(await page.evaluate(() => window.desktopAPI.getWindowVisible()), false);
  // Simulate renderer suspension without suspending the user's computer.
  await session.send('Page.setWebLifecycleState', { state: 'frozen' });
  await sleep(1200);
  await session.send('Page.setWebLifecycleState', { state: 'active' });
  // Second activation calls the same native restore() as the tray icon.
  execFileSync(binary, [], {
    cwd: root,
    windowsHide: true,
    timeout: 10000,
    env: {
      ...process.env,
      SOSO_TAURI_PROFILE: profile,
      SOSO_TAURI_RUNTIME_DIR: path.join(root, 'build/tauri/runtime'),
    },
  });
  await page.waitForFunction(() => window.desktopAPI.getWindowVisible());
  await checkPlayer(page);
  console.log('TRAY_RESTORE_AND_RESUME_OK');
  await page.locator('.wave-control-stage').waitFor();
  await page.evaluate(() => document.fonts.ready);
  try {
    for (const scale of [1, 1.25, 1.5, 1.75]) {
      const width = Math.round(1920 / scale),
        height = Math.max(620, Math.round(1080 / scale));
      await session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        mobile: false,
        deviceScaleFactor: scale,
      });
      await sleep(400);
      assert.equal(await page.evaluate(() => devicePixelRatio), scale);
      await checkPlayer(page);
      const layout = await page.evaluate(() => {
        const rect = (s) => document.querySelector(s).getBoundingClientRect();
        const main = rect('main'),
          deck = rect('.wave-deck'),
          cabinet = rect('.wave-cabinet');
        return {
          width: innerWidth,
          height: innerHeight,
          left: deck.left - main.left,
          right: main.right - cabinet.right,
          gap: cabinet.left - deck.right,
          bottom: main.bottom - cabinet.bottom,
        };
      });
      console.log('DPI', scale, JSON.stringify(layout));
      await page.screenshot({
        path: path.join(root, 'scratch', 'desktop-dpi-' + scale * 100 + '.png'),
        scale: 'css',
      });
      assert.ok(
        layout.width === width &&
          layout.height === height &&
          layout.gap >= 0 &&
          layout.left >= 0 &&
          layout.right >= 0 &&
          layout.bottom >= 0,
      );
    }
  } finally {
    await session.send('Emulation.clearDeviceMetricsOverride');
    await session.detach();
  }
}
