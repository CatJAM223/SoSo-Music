import assert from 'node:assert/strict';
import test from 'node:test';
import { createTauriProviderFetch } from '../src/desktop/main/services/tauriProviderFetch.ts';

test('Tauri provider requests preserve HTTP metadata and bytes used by media probes', async () => {
  const url = 'https://rr1.googlevideo.com/videoplayback';
  const bytes = Buffer.from([0, 255, 31, 128]);
  const controller = new AbortController();
  const fetchProvider = createTauriProviderFetch(async (request, signal) => {
    assert.deepEqual(request, {
      url,
      method: 'GET',
      headers: [['range', 'bytes=0-3']],
      body: null,
      redirect: 'manual',
    });
    assert.equal(signal, controller.signal);
    return {
      status: 206,
      url,
      redirected: false,
      headers: [['content-type', 'audio/mp4']],
      body: bytes.toString('base64'),
    };
  });
  const response = await fetchProvider(url, {
    headers: { Range: 'bytes=0-3' },
    redirect: 'manual',
    signal: controller.signal,
  });
  assert.equal(response.status, 206);
  assert.equal(response.url, url);
  assert.equal(response.headers.get('content-type'), 'audio/mp4');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
});

test('Tauri SoundCloud requests use the native error on failure and skip cancelled work', async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetchProvider = createTauriProviderFetch(async () => {
    calls++;
    throw new Error('STREAM_NETWORK_UNAVAILABLE');
  });
  const url = 'https://api-v2.soundcloud.com/tracks/1';
  await assert.rejects(fetchProvider(url), /STREAM_NETWORK_UNAVAILABLE/);
  controller.abort();
  await assert.rejects(fetchProvider(url, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
});
