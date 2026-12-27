import { extractEventRegistration, extractStatement } from './helpers/sourceInspection.mjs';
import test from 'node:test';
import { createDesktopApi } from '../src/shared/bridge/desktopApi.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { YouTubeMusicService } from '../src/desktop/main/services/youtubeMusic.ts';
import { YouTubeMusicTransport } from '../src/desktop/main/services/youtubeMusicTransport.ts';
import {
  getYouTubeAudioAccessError,
  YOUTUBE_AUDIO_AGE_RESTRICTED,
  YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE,
} from '../src/shared/utils/youtubeAudioAccessError.ts';
import {
  VIDEO_AGE_RESTRICTED,
  getVideoPlaybackError,
  isAgeRestrictedVideo,
} from '../src/shared/utils/videoPlaybackError.ts';

test('Clip resolver preserves the verified age restriction across IPC, without redundant anonymous retries', async (t) => {
  let requests = 0;
  t.mock.method(YouTubeMusicService, 'getVisitorData', async () => '');
  t.mock.method(YouTubeMusicTransport, 'postPlayer', async () => {
    requests++;
    return Response.json({
      playabilityStatus: {
        status: 'LOGIN_REQUIRED',
        reason: 'Sign in to confirm your age',
        desktopLegacyAgeGateReason: 1,
      },
    });
  });
  await assert.rejects(YouTubeMusicService.resolveDirectVideoStream('agefixture1'), {
    message: VIDEO_AGE_RESTRICTED,
  });
  assert.equal(requests, 1);
  assert.equal(
    getVideoPlaybackError(
      new Error(
        "Error invoking remote method 'music:getVideoStream': Error: " + VIDEO_AGE_RESTRICTED,
      ),
    ),
    'age-restricted',
  );
  assert.equal(
    isAgeRestrictedVideo({
      status: 'LOGIN_REQUIRED',
      reason: 'Sign in to confirm you are not a bot',
    }),
    false,
  );
  assert.equal(getVideoPlaybackError(new Error('Network failed')), 'unavailable');
});

test('Clip resolver still selects a playable stream for an unrestricted clip', async (t) => {
  t.mock.method(YouTubeMusicService, 'getVisitorData', async () => '');
  t.mock.method(YouTubeMusicTransport, 'postPlayer', async () =>
    Response.json({
      playabilityStatus: { status: 'OK' },
      streamingData: {
        adaptiveFormats: [
          { url: 'https://media.example/360', mimeType: 'video/mp4', height: 360 },
          { url: 'https://media.example/720', mimeType: 'video/mp4', height: 720 },
        ],
      },
    }),
  );
  assert.equal(
    await YouTubeMusicService.resolveDirectVideoStream('okfixture01'),
    'https://media.example/720',
  );
});

test('An anonymous age prompt does not replace a confirmed signed-in format failure', async (t) => {
  const unavailable = (kind) => async () => {
    throw new Error('Unsupported signed media', { cause: new Error('no-supported-' + kind) });
  };
  YouTubeMusicService.setAccountResolver(unavailable('audio'));
  YouTubeMusicService.setAccountVideoResolver(unavailable('video'));
  t.after(() => {
    YouTubeMusicService.setAccountResolver(null);
    YouTubeMusicService.setAccountVideoResolver(null);
  });
  t.mock.method(YouTubeMusicService, 'getVisitorData', async () => '');
  t.mock.method(YouTubeMusicTransport, 'postPlayer', async () =>
    Response.json({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Confirm your age' } }),
  );
  await assert.rejects(YouTubeMusicService.resolveDirectAudioStream('fixtureaud1'), {
    message: YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE,
  });
  await assert.rejects(YouTubeMusicService.resolveDirectVideoStream('fixturevid1'), {
    message: YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE,
  });
  assert.equal(
    getYouTubeAudioAccessError(YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE),
    'account-stream-unavailable',
  );
  assert.equal(
    getVideoPlaybackError(YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE),
    'account-stream-unavailable',
  );
});

for (const duringFallback of [false, true]) {
  test(
    'Playback retries signed audio ' + (duringFallback ? 'during' : 'after') + ' a failed prefetch',
    async (t) => {
      const id = duringFallback ? 'n05eLkAbPtI' : 'tRAmPLYjbGg';
      const url = 'https://rr1.googlevideo.com/videoplayback?itag=140';
      const attempts = [];
      const fallback = Promise.withResolvers();
      const started = Promise.withResolvers();
      YouTubeMusicService.setAccountResolver(async (videoId, options) => {
        assert.equal(videoId, id);
        attempts.push(!!options.allowSessionRecovery);
        if (options.allowSessionRecovery) return { url, client: 'TVHTML5', deliveryVerified: true };
        throw new Error('Unsupported signed format', { cause: new Error('no-supported-audio') });
      });
      t.after(() => YouTubeMusicService.setAccountResolver(null));
      t.mock.method(YouTubeMusicService, 'getVisitorData', async () => '');
      t.mock.method(YouTubeMusicTransport, 'postPlayer', async () => {
        started.resolve();
        await fallback.promise;
        return Response.json({
          playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Confirm your age' },
        });
      });
      const prefetch = () => YouTubeMusicService.resolveDirectAudioStream(id);
      const play = () =>
        YouTubeMusicService.resolveDirectAudioStream(id, false, false, {
          allowSessionRecovery: true,
        });
      const pending = assert.rejects(prefetch(), { message: YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE });
      await started.promise;
      const click = duringFallback ? play() : null;
      fallback.resolve();
      await pending;
      if (!duringFallback)
        await assert.rejects(prefetch(), { message: YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE });
      assert.equal(await (click ?? play()), url);
      assert.deepEqual(attempts, [false, true]);
    },
  );
}

test('A signed delivery failure cannot become an anonymous age warning on playback', async (t) => {
  let calls = 0;
  YouTubeMusicService.setAccountResolver(async () => {
    calls++;
    throw new Error('Delivery refused', { cause: new Error('cdn-http-403') });
  });
  t.after(() => YouTubeMusicService.setAccountResolver(null));
  t.mock.method(YouTubeMusicService, 'getVisitorData', async () => '');
  t.mock.method(YouTubeMusicTransport, 'postPlayer', async () =>
    Response.json({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Confirm your age' } }),
  );
  for (const allowSessionRecovery of [false, true, true]) {
    await assert.rejects(
      YouTubeMusicService.resolveDirectAudioStream('fixturecdn1', false, false, {
        allowSessionRecovery,
      }),
      {
        message: YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE,
      },
    );
  }
  assert.equal(calls, 2);
});

test('A failed YouTube delivery keeps the selected recording even when competing uploads exist', async (t) => {
  const track = {
    id: 'yt_original001',
    source: 'youtube',
    title: 'Fixture Song',
    duration: 180,
    artist: { name: 'Artist' },
  };
  const publicUpload = { ...track, id: 'yt_studioAlt01' };
  let failure;
  const resolved = [];
  t.mock.method(YouTubeMusicService, 'resolveDirectAudioStream', async (id) => {
    resolved.push(id);
    assert.equal(id, 'original001');
    if (failure) throw new Error(failure);
    return resolved.length === 1 ? 'https://test.googlevideo.com/videoplayback' : '';
  });
  const search = t.mock.method(YouTubeMusicService, 'search', async () => ({
    data: [publicUpload],
  }));
  assert.equal(
    await YouTubeMusicService.getFullStreamUrl(track, { allowSessionRecovery: true }),
    'https://test.googlevideo.com/videoplayback',
  );
  for (const code of [YOUTUBE_ACCOUNT_STREAM_UNAVAILABLE, YOUTUBE_AUDIO_AGE_RESTRICTED]) {
    failure = code;
    await assert.rejects(
      YouTubeMusicService.getFullStreamUrl(track, {
        forceRefresh: true,
        allowSessionRecovery: true,
      }),
      { message: code },
    );
  }
  failure = undefined;
  assert.equal(await YouTubeMusicService.getFullStreamUrl(track), '');
  assert.deepEqual(resolved, ['original001', 'original001', 'original001', 'original001']);
  assert.equal(track.id, 'yt_original001');
  assert.equal(search.mock.callCount(), 0);
});

for (const platform of ['desktop']) {
  test(`${platform} clip UI: retry uses the found ID and age gate explains the failure`, () => {
    const entry = fs.readFileSync(
      new URL(`../src/${platform}/ui/DesktopApp.tsx`, import.meta.url),
      'utf8',
    );
    assert.match(
      entry,
      /shared\/components\/NowPlayingPanel/,
      'platform must use the shared karaoke implementation',
    );
    const source =
      fs.readFileSync(new URL('../src/shared/components/TrackVideo.tsx', import.meta.url), 'utf8') +
      '\n' +
      fs.readFileSync(new URL('../src/shared/hooks/useTrackVideo.ts', import.meta.url), 'utf8');
    const begin = source.indexOf('  const handleVideoToggle = () => {');
    const end = source.indexOf('  return {', begin);
    let error = 'unavailable',
      attempt = 0,
      show = false,
      toast = '';
    const context = {
      youtubeDisabled: false,
      videoRecoveryRef: {},
      videoFreshRequestRef: {},
      activeVideoId: 'found-video',
      clipSearchStatus: 'found',
      clipPlaybackError: error,
      emitToast: (message) => (toast = message),
      currentTrack: { id: 'yt_fixture1234' },
      setClipPlaybackError: (value) => (error = value),
      setVideoResolveAttempt: (update) => (attempt = update(attempt)),
      setShowVideo: (value) => (show = value),
    };
    vm.runInNewContext(source.slice(begin, end) + '\nhandleVideoToggle();', context);
    assert.equal(error, null);
    assert.equal(attempt, 1);
    assert.equal(show, true);
    assert.equal(toast, '');
    vm.runInNewContext(source.slice(begin, end) + '\nhandleVideoToggle();', {
      ...context,
      clipPlaybackError: 'age-restricted',
    });
    assert.match(toast, /подтверждения возраста для этого клипа/);
    assert.equal(attempt, 1, 'verified age gate should not repeat an anonymous request');
  });
  test(`${platform} clip UI: a failed native clip returns to the cover`, async () => {
    const entry = fs.readFileSync(
      new URL(`../src/${platform}/ui/DesktopApp.tsx`, import.meta.url),
      'utf8',
    );
    assert.match(
      entry,
      /shared\/components\/NowPlayingPanel/,
      'platform must use the shared karaoke implementation',
    );
    const source =
      fs.readFileSync(new URL('../src/shared/components/TrackVideo.tsx', import.meta.url), 'utf8') +
      '\n' +
      fs.readFileSync(new URL('../src/shared/hooks/useTrackVideo.ts', import.meta.url), 'utf8');
    const { stripTypeScriptTypes } = await import('node:module');
    assert.doesNotMatch(source, /youtube-nocookie\.com\/embed/);
    assert.match(
      source,
      /crossOrigin=\{window\.__SOSO_MEDIA_ORIGIN__ \? 'anonymous' : undefined\}/,
    );
    let show = true,
      error = null,
      resolving = true,
      url = 'https://rr1.googlevideo.com/old.mp4';
    const context = {
      useCallback: (handler) => handler,
      setShowVideo: (value) => (show = value),
      setClipPlaybackError: (value) => (error = value),
      setIsResolvingVideoStream: (value) => (resolving = value),
      setVideoStreamUrl: (value) => (url = value),
    };
    const registration = extractStatement(source, (text) =>
      text.startsWith('const showCoverAfterClipFailure = useCallback'),
    );
    vm.runInNewContext(
      stripTypeScriptTypes(registration) + "\nshowCoverAfterClipFailure('unavailable');",
      context,
    );
    assert.equal(show, false);
    assert.equal(error, 'unavailable');
    assert.equal(resolving, false);
    assert.equal(url, null);
  });
}

test('Clips prefer the connected account over anonymous age-gated requests and cache the result', async (t) => {
  let accountRequests = 0,
    anonymousRequests = 0;
  YouTubeMusicService.setAccountVideoResolver(async () => {
    accountRequests++;
    return { url: 'https://rr1.googlevideo.com/manifest/hls_playlist/clip.m3u8' };
  });
  t.after(() => YouTubeMusicService.setAccountVideoResolver(null));
  t.mock.method(YouTubeMusicTransport, 'postPlayer', async () => {
    anonymousRequests++;
    assert.fail('A working authenticated clip must not use anonymous transport');
  });
  assert.match(await YouTubeMusicService.resolveDirectVideoStream('accountvid1'), /clip.m3u8/);
  assert.match(await YouTubeMusicService.resolveDirectVideoStream('accountvid1'), /clip.m3u8/);
  assert.equal(accountRequests, 1);
  assert.equal(anonymousRequests, 0);
});

test('An account age denial stays explicit; connecting another account invalidates cached video URLs', async (t) => {
  t.mock.method(
    YouTubeMusicTransport,
    'fetch',
    async () =>
      new Response(new Uint8Array([0, 0, 0, 1]), {
        status: 206,
        headers: { 'content-type': 'video/mp4' },
      }),
  );
  YouTubeMusicService.setAccountVideoResolver(async () => {
    throw new Error('YOUTUBE_AUDIO_AGE_RESTRICTED');
  });
  t.after(() => YouTubeMusicService.setAccountVideoResolver(null));
  await assert.rejects(YouTubeMusicService.resolveDirectVideoStream('accountage1'), {
    message: VIDEO_AGE_RESTRICTED,
  });
  YouTubeMusicService.setAccountVideoResolver(async () => ({
    url: 'https://rr1.googlevideo.com/new-account.mp4',
  }));
  assert.equal(
    await YouTubeMusicService.resolveDirectVideoStream('accountage1'),
    'https://rr1.googlevideo.com/new-account.mp4',
  );
});

test('Disconnecting while a clip is resolving cannot cache an old account URL', async (t) => {
  let resolve;
  YouTubeMusicService.setAccountVideoResolver(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  t.after(() => YouTubeMusicService.setAccountVideoResolver(null));
  const pending = YouTubeMusicService.resolveDirectVideoStream('staleclip01');
  YouTubeMusicService.setAccountVideoResolver(null);
  resolve({ url: 'https://rr1.googlevideo.com/old-account.mp4' });
  assert.equal(await pending, '');
  assert.equal(YouTubeMusicService.videoStreamCache.size, 0);
});

test('Failed cached clip URLs can be refreshed, while prefetch and initial playback share a request', async (t) => {
  t.mock.method(
    YouTubeMusicTransport,
    'fetch',
    async () =>
      new Response(new Uint8Array([0, 0, 0, 1]), {
        status: 206,
        headers: { 'content-type': 'video/mp4' },
      }),
  );
  let calls = 0,
    finish;
  YouTubeMusicService.setAccountVideoResolver(() => {
    calls++;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  t.after(() => YouTubeMusicService.setAccountVideoResolver(null));
  const a = YouTubeMusicService.resolveDirectVideoStream('retryclip01'),
    b = YouTubeMusicService.resolveDirectVideoStream('retryclip01');
  assert.equal(calls, 1);
  finish({ url: 'https://rr1.googlevideo.com/old.mp4' });
  assert.equal(await a, await b);
  assert.equal(
    await YouTubeMusicService.resolveDirectVideoStream('retryclip01'),
    'https://rr1.googlevideo.com/old.mp4',
  );
  assert.equal(calls, 1);
  const fresh = YouTubeMusicService.resolveDirectVideoStream('retryclip01', false, true);
  assert.equal(calls, 2);
  finish({ url: 'https://rr1.googlevideo.com/fresh.mp4' });
  assert.equal(await fresh, 'https://rr1.googlevideo.com/fresh.mp4');
});
test('A late failed attempt cannot overwrite a forced new clip or return stale URLs to waiting callers', async (t) => {
  t.mock.method(
    YouTubeMusicTransport,
    'fetch',
    async () =>
      new Response(new Uint8Array([0, 0, 0, 1]), {
        status: 206,
        headers: { 'content-type': 'video/mp4' },
      }),
  );
  const finishes = [];
  YouTubeMusicService.setAccountVideoResolver(
    () => new Promise((resolve) => finishes.push(resolve)),
  );
  t.after(() => YouTubeMusicService.setAccountVideoResolver(null));
  const old = YouTubeMusicService.resolveDirectVideoStream('raceclip001'),
    shared = YouTubeMusicService.resolveDirectVideoStream('raceclip001');
  const fresh = YouTubeMusicService.resolveDirectVideoStream('raceclip001', false, true);
  assert.equal(finishes.length, 2);
  finishes[1]({ url: 'https://rr1.googlevideo.com/fresh.mp4' });
  assert.equal(await fresh, 'https://rr1.googlevideo.com/fresh.mp4');
  finishes[0]({ url: 'https://rr1.googlevideo.com/stale.mp4' });
  assert.equal(await old, '');
  assert.equal(await shared, '');
  assert.equal(
    await YouTubeMusicService.resolveDirectVideoStream('raceclip001'),
    'https://rr1.googlevideo.com/fresh.mp4',
  );
});

test('Desktop API and main video IPC pass force-refresh to the resolver', async () => {
  const { stripTypeScriptTypes } = await import('node:module');
  const main = fs.readFileSync(
    new URL('../src/desktop/main/ipc/catalogHandlers.ts', import.meta.url),
    'utf8',
  );
  const registration = extractEventRegistration(main, 'music:getVideoStream');
  let listener;
  const resolved = [];
  vm.runInNewContext(stripTypeScriptTypes(registration), {
    ipcMain: {
      handle(_channel, fn) {
        listener = fn;
      },
    },
    YouTubeMusicService: {
      resolveDirectVideoStream(...args) {
        resolved.push(args);
        return Promise.resolve('stream');
      },
    },
  });
  const api = createDesktopApi({
    invoke(channel, ...args) {
      assert.equal(channel, 'music:getVideoStream');
      return listener({}, ...args);
    },
  });
  await api.getVideoStream('retryclip01', { forceRefresh: true });
  assert.deepEqual(resolved[0], ['retryclip01', false, true]);
  await api.getVideoStream('retryclip01');
  assert.deepEqual(resolved[1], ['retryclip01', false, false]);
  assert.equal(await api.getVideoStream('../file', { forceRefresh: true }), '');
  assert.equal(resolved.length, 2);
});

test('An authenticated video address rejected by the CDN falls back before caching or showing it', async (t) => {
  let probes = 0,
    anonymous = 0;
  YouTubeMusicService.setAccountVideoResolver(async () => ({
    url: 'https://rr1.googlevideo.com/videoplayback?itag=18',
  }));
  t.after(() => YouTubeMusicService.setAccountVideoResolver(null));
  t.mock.method(YouTubeMusicTransport, 'fetch', async (url, options) => {
    probes++;
    assert.equal(options.headers.Range, 'bytes=0-1023');
    assert.equal(options.cache, 'no-store');
    return new Response('Forbidden', { status: 403, headers: { 'Content-Type': 'text/plain' } });
  });
  t.mock.method(YouTubeMusicService, 'getVisitorData', async () => '');
  t.mock.method(YouTubeMusicTransport, 'postPlayer', async () => {
    anonymous++;
    return Response.json({
      playabilityStatus: { status: 'OK' },
      streamingData: {
        formats: [
          { url: 'https://rr2.googlevideo.com/working.mp4', mimeType: 'video/mp4', height: 360 },
        ],
      },
    });
  });
  assert.equal(
    await YouTubeMusicService.resolveDirectVideoStream('cdnfail0001'),
    'https://rr2.googlevideo.com/working.mp4',
  );
  assert.equal(probes, 1);
  assert.equal(anonymous, 1);
  assert.equal(
    await YouTubeMusicService.resolveDirectVideoStream('cdnfail0001'),
    'https://rr2.googlevideo.com/working.mp4',
  );
  assert.equal(
    probes,
    1,
    'Cache contains the working fallback, never the rejected account address',
  );
});

test('A playable account clip is probed once and a full-file response is canceled after its first chunk', async (t) => {
  let canceled = 0,
    probes = 0;
  YouTubeMusicService.setAccountVideoResolver(async () => ({
    url: 'https://rr1.googlevideo.com/probe.mp4',
  }));
  t.after(() => YouTubeMusicService.setAccountVideoResolver(null));
  t.mock.method(YouTubeMusicTransport, 'fetch', async () => {
    probes++;
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array([0, 0, 0, 1]));
        },
        cancel() {
          canceled++;
        },
      }),
      { status: 200, headers: { 'content-type': 'video/mp4' } },
    );
  });
  t.mock.method(YouTubeMusicTransport, 'postPlayer', async () =>
    assert.fail('Verified account video must keep priority'),
  );
  assert.equal(
    await YouTubeMusicService.resolveDirectVideoStream('goodprobe01'),
    'https://rr1.googlevideo.com/probe.mp4',
  );
  assert.equal(
    await YouTubeMusicService.resolveDirectVideoStream('goodprobe01'),
    'https://rr1.googlevideo.com/probe.mp4',
  );
  assert.equal(canceled, 1);
  assert.equal(probes, 1);
});
test('An account change during CDN validation discards the previous account result', async (t) => {
  let finish;
  YouTubeMusicService.setAccountVideoResolver(async () => ({
    url: 'https://rr1.googlevideo.com/old.mp4',
  }));
  t.after(() => YouTubeMusicService.setAccountVideoResolver(null));
  t.mock.method(
    YouTubeMusicTransport,
    'fetch',
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = YouTubeMusicService.resolveDirectVideoStream('probechange');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finish, 'function');
  YouTubeMusicService.setAccountVideoResolver(null);
  finish(
    new Response(new Uint8Array([1]), { status: 206, headers: { 'content-type': 'video/mp4' } }),
  );
  assert.equal(await pending, '');
  assert.equal(YouTubeMusicService.videoStreamCache.size, 0);
});

for (const [reason, code, expected] of [
  ['Sign in to confirm you are not a bot', 'YOUTUBE_VIDEO_BOT_CHECK', 'verification-required'],
  ['Please sign in', 'YOUTUBE_VIDEO_LOGIN_REQUIRED', 'sign-in-required'],
]) {
  test('Clip access cause survives anonymous retry and IPC: ' + expected, async (t) => {
    YouTubeMusicService.setAccountVideoResolver(null);
    let calls = 0;
    t.mock.method(YouTubeMusicService, 'getVisitorData', async () => '');
    t.mock.method(YouTubeMusicTransport, 'postPlayer', async () => {
      calls++;
      return Response.json({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason } });
    });
    await assert.rejects(
      YouTubeMusicService.resolveDirectVideoStream(
        expected === 'verification-required' ? 'hintbot0001' : 'hintlogin01',
      ),
      { message: code },
    );
    assert.equal(calls, 2, 'The access hint appears after the existing bounded retry');
    assert.equal(
      getVideoPlaybackError(
        new Error("Error invoking remote method 'music:getVideoStream': Error: " + code),
      ),
      expected,
    );
  });
}
