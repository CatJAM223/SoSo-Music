import test from 'node:test';
import assert from 'node:assert/strict';
import { english } from '../src/shared/i18n/en.ts';
const values = new Map();
globalThis.localStorage = {
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, value),
};
const storageListeners = new Set();
globalThis.window = {
  addEventListener: (type, fn) => {
    if (type === 'storage') storageListeners.add(fn);
  },
  removeEventListener: (type, fn) => storageListeners.delete(fn),
};
globalThis.document = { documentElement: { lang: '' } };
const { t, getLocale, getIntlLocale, setLocale, subscribeLocale } =
  await import('../src/shared/i18n/locale.ts');
test('Language changes persist, notify mounted consumers, and update document language without remounting', () => {
  assert.equal(getLocale(), 'ru');
  let renders = 0;
  const unsubscribe = subscribeLocale(() => renders++);
  setLocale('en');
  assert.equal(values.get('soso_language'), 'en');
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(renders, 1);
  assert.equal(t('Моя волна'), 'My Wave');
  assert.equal(getIntlLocale(), 'en-US');
  setLocale('en');
  assert.equal(renders, 1);
  setLocale('ru');
  assert.equal(t('Моя волна'), 'Моя волна');
  unsubscribe();
  assert.equal(storageListeners.size, 0);
});
test('An isolated overlay does not publish its local default language back to the main application', () => {
  const sent = [];
  window.location = { hash: '#/overlay' };
  window.desktopAPI = { setInterfaceLanguage: async (language) => sent.push(language) };
  setLocale('en');
  setLocale('ru');
  assert.deepEqual(sent, []);
  window.location.hash = '';
  setLocale('en');
  assert.deepEqual(sent, ['en']);
  setLocale('ru');
  delete window.location;
  delete window.desktopAPI;
});

test('Interpolation leaves music metadata untouched and preserves sentence spacing', () => {
  setLocale('en');
  assert.equal(t('Ошибка: {0}', 'Русское название'), 'Error: Русское название');
  assert.equal(t(' треков'), ' tracks');
  assert.equal(t('Unknown song title'), 'Unknown song title');
  assert.equal(t('constructor'), 'constructor');
  assert.equal(t('toString'), 'toString');
  assert.equal(t('{0} ч {1} мин', 2, 3), '2 h 3 min');
  assert.ok(Object.keys(english).length > 700);
  setLocale('ru');
});
test('A language change in another window is applied and listener cleanup is complete', () => {
  const off = subscribeLocale(() => {});
  values.set('soso_language', 'en');
  for (const fn of storageListeners) fn({ key: 'soso_language' });
  assert.equal(getLocale(), 'en');
  values.delete('soso_language');
  for (const fn of storageListeners) fn({ key: null });
  assert.equal(getLocale(), 'ru');
  off();
  assert.equal(storageListeners.size, 0);
});

test('The desktop language bridge sends the selected locale', async () => {
  const { createDesktopApi } = await import('../src/shared/bridge/desktopApi.ts');
  const calls = [];
  const api = createDesktopApi({ invoke: async (...args) => calls.push(args) });
  await api.setInterfaceLanguage('en');
  await api.setInterfaceLanguage('ru');
  assert.deepEqual(calls, [
    ['app:setInterfaceLanguage', 'en'],
    ['app:setInterfaceLanguage', 'ru'],
  ]);
});
