'use strict';

const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');

let browser;
let requestFilter;
let closing;

async function start() {
  if (!browser) {
    browser = chromium.launch({
      channel:
        process.platform === 'win32' && !process.env.SOSO_TEST_CHROMIUM ? 'msedge' : 'chromium',
      executablePath: process.env.SOSO_TEST_CHROMIUM,
      args: ['--allow-file-access-from-files', '--autoplay-policy=no-user-gesture-required'],
    });
  }
  await browser;
}

function exit(code = 0) {
  process.exitCode = code;
  if (!closing) {
    closing = browser?.then((session) => session.close()).catch(console.error);
  }
  return closing;
}

const fixture = { start, exit };
const network = {
  onBeforeRequest(filter) {
    requestFilter = filter;
  },
};

class ChromiumPage extends EventEmitter {
  constructor({ width = 1024, height = 768 } = {}) {
    super();
    this.viewport = { width, height };
    this.page = this.open();
    this.pendingInput = this.page;
    this.devtools = {
      sendCommand: async (method, params) => (await this.protocol).send(method, params),
    };
  }

  async open() {
    await start();
    const context = await (
      await browser
    ).newContext({
      viewport: this.viewport,
      serviceWorkers: 'block',
    });
    this.context = context;
    const blocked = new Set();
    await context.route('**/*', (route) => {
      const request = route.request();
      const url = request.url();
      const permit = ({ cancel }) => {
        if (!cancel) return route.continue();
        blocked.add(url);
        return route.abort();
      };
      if (requestFilter)
        return requestFilter({ url, resourceType: request.resourceType() }, permit);
      return permit({ cancel: !/^(?:file|blob|data|devtools):/.test(url) });
    });
    const page = await context.newPage();
    this.protocol = context.newCDPSession(page);
    page.on('console', (message) => {
      const level = message.type();
      const text = message.text();
      if (text.startsWith('Failed to load resource:') && blocked.has(message.location().url))
        return;
      this.emit('console-message', { level, message: text }, level === 'error' ? 3 : 1, text);
    });
    page.on('pageerror', (error) => {
      this.emit('console-message', { level: 'error', message: error.message }, 3, error.message);
    });
    page.on('crash', () => this.emit('crash', new Error('Chromium renderer crashed')));
    page.on('close', () => this.emit('closed'));
    return page;
  }

  async loadFile(filename, options = {}) {
    const page = await this.pendingInput;
    const url = pathToFileURL(filename);
    url.hash = options.hash ?? '';
    for (const [key, value] of Object.entries(options.query ?? {}))
      url.searchParams.set(key, value);
    await page.goto(url.href, { waitUntil: 'load', timeout: 15_000 });
  }

  async evaluate(expression) {
    return (await this.pendingInput).evaluate(expression);
  }

  async addInitScript(script) {
    await (await this.page).addInitScript(script);
  }

  async exposeBinding(name, callback) {
    await (await this.page).exposeBinding(name, callback);
  }

  enqueueInput(callback) {
    this.pendingInput = this.pendingInput.then(async (page) => {
      await callback(page);
      return page;
    });
    return this.pendingInput.then(() => undefined);
  }

  setContentSize(width, height) {
    this.viewport = { width, height };
    return this.enqueueInput((page) => page.setViewportSize({ width, height }));
  }

  setZoomFactor(zoom) {
    return this.enqueueInput((page) =>
      page.evaluate((value) => {
        document.documentElement.style.zoom = value;
      }, zoom),
    );
  }

  sendInputEvent(event) {
    return this.enqueueInput(async (page) => {
      const { type, x, y, button, clickCount, keyCode, modifiers = [] } = event;
      if (type === 'mouseMove') return page.mouse.move(x, y);
      if (type === 'mouseDown' || type === 'mouseUp') {
        await page.mouse.move(x, y);
        return page.mouse[type === 'mouseDown' ? 'down' : 'up']({ button, clickCount });
      }
      if (type === 'mouseWheel') return page.mouse.wheel(event.deltaX ?? 0, event.deltaY ?? 0);
      const keys = {
        Up: 'ArrowUp',
        Down: 'ArrowDown',
        Left: 'ArrowLeft',
        Right: 'ArrowRight',
        Space: 'Space',
        Return: 'Enter',
      };
      const names = { control: 'Control', shift: 'Shift', alt: 'Alt', meta: 'Meta' };
      const key = keys[keyCode] ?? keyCode;
      if (type === 'keyDown') {
        for (const modifier of modifiers) await page.keyboard.down(names[modifier] ?? modifier);
        return page.keyboard.down(key);
      }
      if (type === 'keyUp') {
        await page.keyboard.up(key);
        for (const modifier of modifiers) await page.keyboard.up(names[modifier] ?? modifier);
        return;
      }
      if (type === 'char') return page.keyboard.insertText(keyCode);
      throw new Error(`Unknown browser input ${type}`);
    });
  }

  insertText(text) {
    return this.enqueueInput((page) => page.keyboard.insertText(text));
  }

  async capturePage(clip) {
    const page = await this.pendingInput;
    const png = await page.screenshot({ clip, timeout: 5000, scale: 'css' });
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    return {
      toPNG: () => png,
      getSize: () => ({ width, height }),
      async toBitmap() {
        const rgba = await page.evaluate(async (source) => {
          const bytes = Uint8Array.from(atob(source), (value) => value.charCodeAt(0));
          const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          const canvas = new OffscreenCanvas(image.width, image.height);
          const ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0);
          image.close();
          return Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
        }, png.toString('base64'));
        return Buffer.from(rgba);
      },
    };
  }

  async close() {
    await this.page;
    await this.context.close();
  }
}

module.exports = { ChromiumPage, fixture, network };
