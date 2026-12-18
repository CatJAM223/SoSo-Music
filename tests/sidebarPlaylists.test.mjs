import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readSidebarSettings,
  reconcileSidebarPins,
  selectSidebarPlaylists,
} from '../src/desktop/ui/sidebarPlaylists.ts';

const playlists = Object.freeze([
  { id: 'a', name: 'Mix 10', track_count: 7 },
  { id: 'b', name: 'Mix 2', track_count: 7 },
  { id: 'c', name: 'Ёлка' },
  { id: 'd', name: 'Mix 1', track_count: 4 },
]);
const defaults = { pinned: [], sort: 'default', descending: false, compact: false };
const ids = (settings, query = '') =>
  selectSidebarPlaylists(playlists, { ...defaults, ...settings }, query, 'ru').map((p) => p.id);

test('Pins keep library order by default and stay above both sort directions', () => {
  const pinned = ['d', 'b'];
  assert.deepEqual(ids({}), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ids({ pinned }), ['b', 'd', 'a', 'c']);
  assert.deepEqual(ids({ pinned, sort: 'count' }), ['d', 'b', 'c', 'a']);
  assert.deepEqual(ids({ pinned, sort: 'count', descending: true }), ['b', 'd', 'a', 'c']);
  assert.deepEqual(ids({ sort: 'count', descending: true }), ['a', 'b', 'd', 'c']);
});

test('Filters apply to both groups and preserve natural numerical order', () => {
  assert.deepEqual(ids({ sort: 'name' }, ' MIX '), ['d', 'b', 'a']);
  assert.deepEqual(ids({ sort: 'name', descending: true }, 'mix'), ['a', 'b', 'd']);
  assert.deepEqual(ids({ pinned: ['c', 'a'] }, 'елка'), ['c']);
  assert.deepEqual(ids({ pinned: ['a'] }, 'missing'), []);
});

test('Only removal from the full library clears pins, and renaming preserves them', () => {
  const settings = { ...defaults, pinned: ['a', 'b'] };
  assert.equal(reconcileSidebarPins(settings, playlists), settings);
  assert.deepEqual(reconcileSidebarPins(settings, [{ id: 'b', name: 'New' }]).pinned, ['b']);
});

test('Sidebar settings survive reload and tolerate unavailable or invalid storage', () => {
  const settings = { pinned: ['b'], sort: 'count', descending: true, compact: true };
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let value = JSON.stringify(settings);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => value },
  });
  try {
    assert.deepEqual(readSidebarSettings(), settings);
    value = '{"pinned":["a",0,"a"],"sort":"unknown","compact":"false"}';
    assert.deepEqual(readSidebarSettings(), { ...defaults, pinned: ['a'] });
    value = '{';
    assert.deepEqual(readSidebarSettings(), defaults);
    globalThis.localStorage.getItem = () => {
      throw Error('unavailable');
    };
    assert.deepEqual(readSidebarSettings(), defaults);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  }
});
