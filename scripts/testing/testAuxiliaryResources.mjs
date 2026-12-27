import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(import.meta.url);
const { fixture, ChromiumPage, network } = require('./browserFixture.cjs');
const requested = process.argv[2];
const roles = requested ? [requested] : ['widget', 'overlay'];
assert.ok(roles.every((role) => role === 'widget' || role === 'overlay'));
const scratch = path.join(root, 'scratch');
await fs.mkdir(scratch, { recursive: true });
const directory = await fs.mkdtemp(path.join(scratch, 'auxiliary-resources-'));

try {
  await build({ root, base: './', logLevel: 'error', build: { outDir: directory } });
  for (const role of roles) {
    const scripts = new Set();
    const heavyRequests = [];
    const external = [];
    network.onBeforeRequest(({ url }, permit) => {
      const location = new URL(url);
      const allowed = ['file:', 'data:', 'blob:'].includes(location.protocol);
      if (!allowed) external.push(location.origin);
      if (location.protocol === 'file:' && location.pathname.endsWith('.js'))
        scripts.add(fileURLToPath(location));
      if (location.pathname.endsWith('.wasm')) heavyRequests.push(location.pathname);
      return permit({ cancel: !allowed });
    });
    for (let pass = 0; pass < 3; pass++) {
      const page = new ChromiumPage({ width: 420, height: 190 });
      const commands = [];
      await page.exposeBinding('fixtureCommand', (_connection, command, argument) => {
        commands.push([command, argument]);
      });
      await page.addInitScript(() => {
        localStorage.setItem('soso_accent_color', 'amber');
        const state = {
          track: {
            id: 'fixture',
            title: 'Auxiliary Fixture',
            artist: { name: 'Artist' },
            album: {},
          },
          isPlaying: true,
          currentTime: 12,
          duration: 180,
          isLiked: false,
          volume: 0.6,
        };
        window.desktopAPI = {
          onWidgetStateUpdate(callback) {
            queueMicrotask(() => callback(state));
            return () => {};
          },
          sendWidgetCommand: (...args) => window.fixtureCommand(...args),
          toggleWidget: () => window.fixtureCommand('close'),
          getOverlayState: async () => state,
          getOverlayLanguage: async () => 'ru',
          getOverlayOpacity: async () => 100,
          getOverlayEditing: async () => false,
          getOverlayLayout: async () => ({ track: { x: 0.1, y: 0.1 } }),
        };
      });
      try {
        await page.loadFile(path.join(directory, 'index.html'), { hash: `/${role}` });
        const browser = await page.page;
        await browser.getByText('Auxiliary Fixture', { exact: true }).waitFor({ timeout: 5000 });
        assert.equal(await browser.locator('#app-preloader').count(), 0);
        if (role === 'widget') {
          await browser.getByTitle('Следующий трек').click();
          await browser.getByTitle('Закрыть виджет').click();
          assert.ok(commands.some(([command]) => command === 'next'));
          assert.ok(commands.some(([command]) => command === 'close'));
        } else {
          assert.equal(await browser.locator('[data-overlay-panel="track"]').count(), 1);
        }
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(external, []);
    assert.deepEqual(heavyRequests, []);
    assert.ok(scripts.size > 0);
    for (const script of scripts) {
      assert.doesNotMatch(path.basename(script), /mountPlayer|DesktopApp|vendor-hls/);
      assert.doesNotMatch(await fs.readFile(script, 'utf8'), /\[Wave:Refresh\]/);
    }
    console.log(`AUXILIARY_RESOURCES_OK ${role} (${scripts.size} scripts)`);
  }
} finally {
  await fixture.exit();
  await fs.rm(directory, { recursive: true, force: true });
}
