import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SHORTCUTS,
  normalizeShortcut,
  shortcutFromKey,
} from '../src/shared/utils/desktopControls.ts';
test('Invalid shortcut keys cannot be recorded', () => {
  for (const key of ['Control', 'Shift', 'A+B', 'Control+Control+A', 'Control+Escape', null])
    assert.throws(() => normalizeShortcut(key));
  assert.equal(
    shortcutFromKey({ code: 'KeyO', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }),
    'Control+Shift+O',
  );
});
test('Record single keys, modifiers and numpad shortcuts', () => {
  for (const key of Object.values(DEFAULT_SHORTCUTS)) assert.equal(normalizeShortcut(key), key);
  for (const key of [
    'F8',
    'A',
    'Space',
    'Shift+F8',
    'Control+Space',
    'Alt+Left',
    'Enter',
    'num5',
    'numadd',
    '-',
    '=',
  ])
    assert.equal(normalizeShortcut(key), key);
  const event = { code: 'F8', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
  assert.equal(shortcutFromKey(event), 'F8');
  assert.equal(shortcutFromKey({ ...event, shiftKey: true }), 'Shift+F8');
  assert.equal(shortcutFromKey({ ...event, code: 'Numpad5' }), 'num5');
  assert.equal(shortcutFromKey({ ...event, code: 'ControlLeft', ctrlKey: true }), null);
});
