import test from 'node:test';
import assert from 'node:assert';
import {
  THEME_OPTIONS,
  ACCENT_COLOR_OPTIONS,
  EASTER_EGG_THEME_OPTION,
} from '../src/shared/context/themeData.ts';

test('Theme System: Weather Preset is registered with clear and rain modes', () => {
  const weatherOption = THEME_OPTIONS.find((t) => t.id === 'weather');
  assert.ok(weatherOption, 'Weather option should exist in THEME_OPTIONS');
  assert.strictEqual(weatherOption.name, 'Погода');
  assert.strictEqual(weatherOption.accentColor, '#158460');
  assert.ok(weatherOption.badge.includes('Weather'), 'Badge should indicate live weather');
});

test('Theme System: Active UI presets include both listening scenes on desktop and mobile', () => {
  const ids = THEME_OPTIONS.map((t) => t.id);
  assert.deepStrictEqual(ids, [
    'nighttrain',
    'cassette',
    'default',
    'sakura',
    'weather',
    'wallpaper',
  ]);
  for (const id of ['nighttrain', 'cassette']) {
    assert.notStrictEqual(THEME_OPTIONS.find((t) => t.id === id).desktopOnly, true);
  }
  assert.strictEqual(ACCENT_COLOR_OPTIONS.length, 8);
});

test('Theme System: Video Wallpaper preset is available on desktop and mobile', () => {
  const wallpaperOption = THEME_OPTIONS.find((t) => t.id === 'wallpaper');
  assert.ok(wallpaperOption, 'Wallpaper option should exist in THEME_OPTIONS');
  assert.strictEqual(wallpaperOption.name, 'Видеообои');
  assert.notStrictEqual(
    wallpaperOption.desktopOnly,
    true,
    'Wallpaper preset must be available on mobile',
  );
});

test('Theme System: Black Hole preset is registered as a secret easter egg theme', () => {
  assert.strictEqual(EASTER_EGG_THEME_OPTION.id, 'blackhole');
  assert.strictEqual(EASTER_EGG_THEME_OPTION.name, 'Чёрная дыра');
  assert.strictEqual(EASTER_EGG_THEME_OPTION.accentColor, '#fb923c');
  assert.strictEqual(EASTER_EGG_THEME_OPTION.bgPreview, '#050308');
  assert.ok(
    EASTER_EGG_THEME_OPTION.badge?.includes('Event Horizon'),
    'Badge should indicate the event horizon',
  );
});
