import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MusicAggregatorService } from '../src/desktop/main/services/musicAggregator.ts';
import { YouTubeMusicService } from '../src/desktop/main/services/youtubeMusic.ts';

import { toMediaFileUrl } from '../src/shared/utils/formatters.ts';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Application CSP permits only local executable scripts and explicitly bounded media sources', () => {
  const html = fs.readFileSync(path.join(projectRoot, 'index.html'), 'utf8');
  const content = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i)?.[1];
  assert.ok(content, 'Application must deliver a CSP');
  const directives = new Map();
  for (const part of content.split(';').filter((part) => part.trim())) {
    const [name, ...values] = part.trim().split(/\s+/);
    assert.ok(!directives.has(name), 'Duplicate CSP directive: ' + name);
    directives.set(name, values);
  }
  assert.deepEqual(directives.get('script-src'), ["'self'", "'wasm-unsafe-eval'"]);
  assert.deepEqual(directives.get('default-src'), ["'self'"]);
  for (const name of ['object-src', 'base-uri', 'form-action'])
    assert.deepEqual(directives.get(name), ["'none'"], name);
  for (const name of ['img-src', 'media-src', 'connect-src'])
    assert.ok(
      directives.get(name).includes('media:'),
      name + ' must explicitly allow authorized local media',
    );
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.equal(body.trim(), '', 'Executable boot scripts must be external local files');
    assert.match(attributes, /\bsrc="\/(?!\/)[^"]+"/);
  }
});

test('Audit Fix: WallpaperBackground URL generator uses media://local/ custom scheme', () => {
  // Windows path
  assert.equal(
    toMediaFileUrl('C:\\Users\\User\\Videos\\wallpaper.mp4'),
    'media://local/C:/Users/User/Videos/wallpaper.mp4',
  );
  // Legacy file URL
  assert.equal(
    toMediaFileUrl('file:///C:/Users/User/Videos/wallpaper.mp4'),
    'media://local/C:/Users/User/Videos/wallpaper.mp4',
  );
  // Path with spaces and hash
  assert.equal(
    toMediaFileUrl('C:\\Media\\my #1 video.mp4'),
    'media://local/C:/Media/my%20%231%20video.mp4',
  );
  // HTTPS URL untouched
  assert.equal(toMediaFileUrl('https://example.com/video.mp4'), 'https://example.com/video.mp4');
});

test('Charts: Desktop YouTube Music routing', async (t) => {
  const desktopTrack = {
    id: 'yt_desktop_1',
    title: 'Desktop chart track',
    artist: { name: 'Desktop Artist' },
    duration: 180,
    source: 'youtube',
  };
  t.mock.method(YouTubeMusicService, 'getCharts', async () => ({ data: [desktopTrack] }));
  const charts = await MusicAggregatorService.getCharts();
  assert.deepEqual(charts.tracks.data, [desktopTrack]);
});
