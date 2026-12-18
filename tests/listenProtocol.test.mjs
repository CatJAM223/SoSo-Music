import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const template = readFileSync(new URL('../src-tauri/src/listen.html', import.meta.url), 'utf8');

function browser(
  page,
  send,
  { visibility = 'visible', embedded = false, prerendering = false } = {},
) {
  const events = new Map();
  const button = {
    hidden: page.includes('<button id="play" hidden'),
    disabled: false,
    textContent: 'Слушать в SoSo Music',
  };
  const status = { textContent: '' };
  const document = {
    visibilityState: visibility,
    prerendering,
    getElementById: (id) => (id === 'play' ? button : status),
    addEventListener: (name, callback) => events.set(name, callback),
    removeEventListener: (name, callback) => {
      if (events.get(name) === callback) events.delete(name);
    },
  };
  const window = {};
  window.self = window;
  window.top = embedded ? {} : window;
  let requests = 0,
    reloads = 0;
  const context = vm.createContext({
    document,
    window,
    AbortController,
    setTimeout,
    clearTimeout,
    location: { reload: () => reloads++ },
    fetch: async (path) => {
      requests++;
      assert.equal(path, '/play/id');
      const response = { status: send() };
      return { ok: response.status === 204, status: response.status };
    },
  });
  vm.runInContext(page.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], context);
  return {
    button,
    status,
    context,
    document,
    requests: () => requests,
    reloads: () => reloads,
    event: (name) => events.get(name)?.(),
    click: () => button.onclick(),
  };
}
async function settled(ui) {
  for (let i = 0; i < 100; i++) {
    if (!vm.runInContext('busy', ui.context)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw Error('Page handoff did not settle');
}

const page = (automatic = true) =>
  template
    .replaceAll('@@nonce@@', 'fixture')
    .replace('@@automatic@@', String(automatic))
    .replace('@@token@@', 'id')
    .replace('@@hidden@@', automatic ? ' hidden' : '');
test('Automatic handoff requires a visible, top-level page and sends once', async () => {
  for (const mode of [{ visibility: 'hidden' }, { prerendering: true }, { embedded: true }]) {
    const ui = browser(page(), () => 204, mode);
    assert.equal(ui.requests(), 0);
    ui.document.visibilityState = 'visible';
    ui.document.prerendering = false;
    ui.event('visibilitychange');
    ui.event('prerenderingchange');
    await settled(ui);
    assert.equal(ui.requests(), mode.embedded ? 0 : 1);
  }
  const manual = browser(page(false), () => 204);
  assert.equal(manual.requests(), 0);
  await manual.click();
  assert.equal(manual.requests(), 1);
});
test('Failed handoff offers retry and an expired link only reloads on user action', async () => {
  for (const status of [410, 503]) {
    const replies = [status, 204];
    const ui = browser(page(), () => replies.shift());
    await settled(ui);
    assert.equal(ui.button.disabled, false);
    assert.equal(ui.button.hidden, false);
    assert.equal(ui.reloads(), 0);
    await ui.click();
    assert.equal(ui.reloads(), status === 410 ? 1 : 0);
    assert.equal(ui.requests(), status === 410 ? 1 : 2);
  }
});
