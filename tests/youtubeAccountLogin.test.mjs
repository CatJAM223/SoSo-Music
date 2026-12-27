import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TauriYouTubeResolver } from '../src/desktop/main/services/tauriYouTubeResolver.ts';
import { YouTubeMusicTransport } from '../src/desktop/main/services/youtubeMusicTransport.ts';
import { PlaybackLogger } from '../src/desktop/main/services/playbackLogger.ts';

function fixture(t) {
  let transport = async () => assert.fail('Supply a local account transport');
  let watch = async () => new Response('', { status: 404 });
  let media = async () =>
    new Response(Uint8Array.of(1, 2, 3), { status: 206, headers: { 'content-type': 'video/mp4' } });
  const logs = [];
  for (const level of ['debug', 'info', 'warn'])
    t.mock.method(PlaybackLogger, level, (message) => logs.push(message));
  t.mock.method(YouTubeMusicTransport, 'fetch', (...args) => media(...args));
  const account = new TauriYouTubeResolver(
    () => {},
    async () => assert.fail('These offline fixtures do not evaluate remote scripts'),
    async () => '',
    (url, init) => (new URL(url).pathname === '/watch' ? watch(url, init) : transport(url, init)),
  );
  return {
    account,
    logs,
    setCookies: (cookies) => account.setCookies(cookies),
    setTransport: (callback) => {
      transport = callback;
    },
    setWatchTransport: (callback) => {
      watch = callback;
    },
    setMediaTransport: (callback) => {
      media = callback;
    },
  };
}

function accountClient(f, getBasicInfo) {
  f.setCookies(['SAPISID', 'SID'].map((name) => ({ name, value: 'synthetic' })));
  f.account.getClient = async () => ({ getBasicInfo, session: { player: undefined } });
}
const validAudioInfo = () => ({
  basic_info: { id: 'W0LiTBNjJ_o', duration: 106 },
  playability_status: { status: 'OK' },
  streaming_data: {
    adaptive_formats: [
      {
        url: 'https://rr1.googlevideo.com/videoplayback',
        itag: 140,
        bitrate: 128000,
        mime_type: 'audio/mp4',
        has_audio: true,
        has_video: false,
        decipher: async () => 'https://rr1.googlevideo.com/videoplayback?token=secret',
      },
    ],
  },
});

async function realAccountClient(f) {
  const { Innertube } = await import('youtubei.js');
  f.setCookies(['SAPISID', 'SID'].map((name) => ({ name, value: 'synthetic' })));

  const client = await Innertube.create({
    cookie: 'SAPISID=synthetic; SID=synthetic',
    generate_session_locally: true,
    retrieve_player: false,
    retrieve_innertube_config: false,
    enable_session_cache: false,
    fetch: (input, init) => f.account.fetch(input, init),
  });
  f.account.getClient = async () => client;
  return client;
}

test('Playback reset discards the account player and keeps login cookies without duplicate notifications', (t) => {
  const { account } = fixture(t);
  let changes = 0;
  account.onChange = () => changes++;
  account.setCookies(['SAPISID', 'SID'].map((name) => ({ name, value: 'synthetic' })));
  const before = account.cookieHeader;
  account.clientRequest = Promise.resolve({});
  account.playerCache.set('old', {});
  account.resetPlaybackSession();
  assert.equal(account.playerCache.size, 0);
  assert.equal(account.clientRequest, null);
  assert.equal(account.cookieHeader, before);
  assert.equal(changes, 1);
});

test('Real YouTube.js signs the account POST and parses a playable Format through the account service', async (t) => {
  const f = fixture(t);
  const requests = [];
  f.setTransport(async (url, init) => {
    requests.push({ url, init });
    assert.equal(new URL(url).pathname, '/youtubei/v1/player');
    return Response.json({
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: 'W0LiTBNjJ_o', lengthSeconds: '106' },
      streamingData: {
        expiresInSeconds: '3600',
        adaptiveFormats: [
          {
            itag: 140,
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 128000,
            audioQuality: 'AUDIO_QUALITY_MEDIUM',
            url: 'https://rr1.googlevideo.com/videoplayback?itag=140',
          },
        ],
      },
    });
  });
  await realAccountClient(f);
  const stream = await f.account.resolve('W0LiTBNjJ_o', {});
  assert.equal(stream.url, 'https://rr1.googlevideo.com/videoplayback?itag=140');
  assert.equal(stream.duration, 106);
  assert.equal(requests.length, 1);
  const { init } = requests[0];
  const payload = JSON.parse(init.body);
  assert.equal(init.method, 'POST');
  assert.equal(payload.videoId, 'W0LiTBNjJ_o');
  assert.equal(payload.context.client.clientName, 'WEB');
  assert.equal(payload.playbackContext.contentPlaybackContext.html5Preference, 'HTML5_PREF_WANTS');
  assert.equal(payload.context.client.browserName, 'Safari');
  assert.equal(payload.context.client.userAgent, init.headers.get('user-agent'));
  assert.equal(init.headers.get('cookie'), 'SAPISID=synthetic; SID=synthetic');
  assert.equal(init.headers.get('x-goog-authuser'), '0');
  const auth = init.headers.get('authorization');
  assert.match(auth, /^SAPISIDHASH \d+_[a-f0-9]{40}$/);
  const [timestamp, hash] = auth.slice('SAPISIDHASH '.length).split('_');
  assert.equal(
    hash,
    createHash('sha1')
      .update(timestamp + ' synthetic ' + init.headers.get('origin'))
      .digest('hex'),
  );

  assert.ok(!f.logs.join(' ').includes('synthetic'));
});

test('A real parsed player denial remains scoped to the requested recording', async (t) => {
  const f = fixture(t);
  let denied = true;
  f.setTransport(async () =>
    Response.json(
      denied
        ? {
            playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in' },
            videoDetails: { videoId: 'W0LiTBNjJ_o' },
          }
        : {
            playabilityStatus: { status: 'OK' },
            videoDetails: { videoId: 'W0LiTBNjJ_o' },
            streamingData: {
              expiresInSeconds: '3600',
              adaptiveFormats: [
                {
                  itag: 140,
                  bitrate: 128000,
                  mimeType: 'audio/mp4',
                  audioQuality: 'AUDIO_QUALITY_MEDIUM',
                  url: 'https://rr1.googlevideo.com/videoplayback?itag=140',
                },
              ],
            },
          },
    ),
  );
  await realAccountClient(f);
  await assert.rejects(f.account.resolve('W0LiTBNjJ_o', {}), /YOUTUBE_AUDIO_LOGIN_REQUIRED/);

  denied = false;
  await f.account.resolve('W0LiTBNjJ_o', {});
});

test('Account transport removes cookie and authorization before fetching a CDN manifest', async (t) => {
  const f = fixture(t);
  await realAccountClient(f);
  let captured;
  f.setTransport(async (_url, init) => {
    captured = init;
    return new Response('#EXTM3U');
  });
  await f.account.fetch(
    new Request('https://rr1.googlevideo.com/manifest/hls', {
      headers: { Cookie: 'SAPISID=synthetic', Authorization: 'secret', 'X-Goog-Authuser': '0' },
    }),
  );
  for (const header of ['cookie', 'authorization', 'x-goog-authuser'])
    assert.equal(captured.headers.get(header), null);
  assert.equal(captured.method, 'GET');
});

test('Real signed account POST resolves a video through the actual Format parser', async (t) => {
  const f = fixture(t);
  let posts = 0;
  f.setTransport(async (url, init) => {
    posts++;
    assert.equal(new URL(url).pathname, '/youtubei/v1/player');
    assert.match(init.headers.get('authorization'), /^SAPISIDHASH /);
    return Response.json({
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: 'W0LiTBNjJ_o', lengthSeconds: '106' },
      streamingData: {
        expiresInSeconds: '3600',
        adaptiveFormats: [
          {
            itag: 136,
            mimeType: 'video/mp4',
            bitrate: 1000000,
            qualityLabel: '720p',
            width: 1280,
            height: 720,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=136',
          },
        ],
      },
    });
  });
  await realAccountClient(f);
  const stream = await f.account.resolveVideo('W0LiTBNjJ_o');
  assert.equal(stream.url, 'https://rr1.googlevideo.com/videoplayback?itag=136');
  assert.equal(posts, 1);
  assert.ok(f.logs.some((x) => x.includes('Authenticated video resolved')));
});

test('SABR-only account response reports missing streams, never a signature or login failure', async (t) => {
  const f = fixture(t);
  f.setTransport(async () =>
    Response.json({
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: 'W0LiTBNjJ_o' },
      streamingData: {
        serverAbrStreamingUrl: 'https://rr1.googlevideo.com/sabr?secret=token',
        adaptiveFormats: [
          {
            itag: 140,
            mimeType: 'audio/mp4',
            audioQuality: 'AUDIO_QUALITY_MEDIUM',
            bitrate: 128000,
          },
        ],
      },
    }),
  );
  await realAccountClient(f);
  await assert.rejects(f.account.resolve('W0LiTBNjJ_o', {}), /Не удалось получить аудио/);
  assert.ok(f.logs.some((x) => x.includes('failure=no-supported-audio')));
  assert.ok(f.logs.some((x) => x.includes('playable=0 hls=false sabr=true')));
  assert.ok(!f.logs.join(' ').includes('secret'));
});

test('A signed SABR-only response can recover verified audio from the TV API for the same ID', async (t) => {
  const f = fixture(t);
  const id = 'W0LiTBNjJ_o';
  const url = 'https://rr1.googlevideo.com/videoplayback?itag=140&c=TVHTML5';
  const signatureCipher = new URLSearchParams({
    url,
    s: 'fixture-challenge',
    sp: 'sig',
  }).toString();
  const calls = [];
  let tvVideoId = id;
  f.setTransport(async (target, init) => {
    assert.equal(new URL(target).pathname, '/youtubei/v1/player');
    const request = JSON.parse(init.body);
    const client = request.context.client.clientName;
    calls.push(client);
    assert.equal(request.videoId, id);
    if (client === 'TVHTML5') {
      assert.match(new Headers(init.headers).get('user-agent'), /Tizen/);
      assert.match(new Headers(init.headers).get('authorization'), /^SAPISIDHASH /);
    }
    return Response.json({
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: client === 'TVHTML5' ? tvVideoId : id },
      streamingData: {
        ...(client === 'WEB' && { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/sabr' }),
        adaptiveFormats: [
          {
            itag: 140,
            mimeType: 'audio/mp4',
            audioQuality: 'AUDIO_QUALITY_MEDIUM',
            bitrate: 128000,
            ...(client === 'TVHTML5' && { signatureCipher }),
          },
        ],
      },
    });
  });
  let probes = 0;
  f.setMediaTransport(async (target, init) => {
    probes++;
    assert.equal(target, url);
    assert.match(new Headers(init.headers).get('user-agent'), /Tizen/);
    assert.equal(new Headers(init.headers).get('cookie'), null);
    return new Response(new Uint8Array([0, 1, 2]), {
      status: 206,
      headers: { 'content-type': 'audio/mp4' },
    });
  });
  const client = await realAccountClient(f);
  client.session.player = {
    player_id: 'fixture1',
    signature_timestamp: 12345,
    decipher: () => assert.fail('Ciphered TV media must use the native signer'),
  };
  let signatures = 0;
  f.account.resolveTvMediaUrl = async (playerId, requestedCipher) => {
    signatures++;
    assert.equal(playerId, 'fixture1');
    assert.equal(requestedCipher, signatureCipher);
    return url;
  };
  const prefetchOptions = { prefetch: true };
  const stream = await f.account.resolve(id, prefetchOptions);
  assert.equal(prefetchOptions.allowSessionRecovery, undefined);
  assert.equal(stream?.url, url);
  assert.equal(stream?.deliveryVerified, true);
  assert.equal(stream?.client, 'TVHTML5');
  assert.deepEqual(calls, ['WEB', 'TVHTML5']);
  assert.equal(probes, 1);
  assert.equal(signatures, 1);
  const download = await f.account.resolve(id, { allowAccountFallback: true });
  assert.equal(download?.url, url);
  assert.equal(download?.deliveryVerified, true);
  assert.equal(download?.client, 'TVHTML5');
  assert.equal(probes, 2);
  assert.equal(signatures, 2);
  assert.equal((await f.account.resolve(id, { allowSessionRecovery: true }))?.url, url);
  tvVideoId = 'tRAmPLYjbGg';
  await assert.rejects(
    f.account.resolve(id, { allowSessionRecovery: true }),
    /Не удалось получить аудио/,
  );
  assert.equal(probes, 3);
  assert.equal(signatures, 3);
});

test('TV delivery checks a direct audio URL when player processing fails and rejects a bad response', async (t) => {
  const f = fixture(t);
  const id = 'W0LiTBNjJ_o';
  const url = 'https://rr1.googlevideo.com/videoplayback?itag=140&c=TVHTML5&n=fixture';
  const client = await realAccountClient(f);
  let processed = 0;
  client.session.player = {
    player_id: 'fixture1',
    signature_timestamp: 12345,
    decipher: async () => {
      processed++;
      throw new Error('Player processing failed');
    },
  };
  f.setTransport(async (_, init) => {
    const tv = JSON.parse(init.body).context.client.clientName === 'TVHTML5';
    return Response.json({
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: id },
      streamingData: tv
        ? { adaptiveFormats: [{ itag: 140, mimeType: 'audio/mp4', bitrate: 128000, url }] }
        : { serverAbrStreamingUrl: 'https://rr1.googlevideo.com/sabr' },
    });
  });
  const probes = [];
  f.setMediaTransport(async (target) => {
    probes.push(target);
    return probes.length === 1
      ? new Response(Uint8Array.of(1), { status: 206, headers: { 'content-type': 'audio/mp4' } })
      : new Response('Forbidden', { status: 403 });
  });
  const stream = await f.account.resolve(id, { allowSessionRecovery: true });
  assert.equal(stream.url, url);
  assert.equal(stream.deliveryVerified, true);
  await assert.rejects(
    f.account.resolve(id, { allowSessionRecovery: true }),
    /Не удалось получить аудио/,
  );
  assert.equal(processed, 2);
  assert.deepEqual(probes, [url, url]);
  assert.ok(!f.logs.join(' ').includes('n=fixture'));
});

test('Unaddressed formats can use TV without a SABR marker only for a confirmed recording', async (t) => {
  const f = fixture(t);
  const id = 'W0LiTBNjJ_o';
  const calls = [];
  const web = validAudioInfo();
  web.streaming_data.adaptive_formats = [{ itag: 140, mime_type: 'audio/mp4' }];
  accountClient(f, async (requested, { client }) => {
    calls.push([requested, client]);
    return client === 'TV' ? validAudioInfo() : web;
  });
  const stream = await f.account.resolve(id, { allowSessionRecovery: true });
  assert.equal(stream.client, 'TVHTML5');
  assert.equal(stream.deliveryVerified, true);
  assert.deepEqual(calls, [
    [id, 'WEB'],
    [id, 'TV'],
  ]);
  web.basic_info.id = 'tRAmPLYjbGg';
  await assert.rejects(f.account.resolve(id, { allowSessionRecovery: true }));
  web.basic_info.id = id;
  web.playability_status.status = 'LOGIN_REQUIRED';
  await assert.rejects(f.account.resolve(id, { allowSessionRecovery: true }), /LOGIN_REQUIRED/);
  assert.equal(calls.filter(([, client]) => client === 'TV').length, 1);
});

test('Real signed account player handles the reported 23 descriptions with only progressive itag 18 addressed', async (t) => {
  const f = fixture(t);
  f.setTransport(async () =>
    Response.json({
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: 'W0LiTBNjJ_o', lengthSeconds: '106' },
      streamingData: {
        expiresInSeconds: '3600',
        adaptiveFormats: Array.from({ length: 22 }, (_, i) => ({
          itag: 140 + i,
          mimeType: 'audio/mp4',
          audioQuality: 'AUDIO_QUALITY_MEDIUM',
          bitrate: 128000,
        })),
        formats: [
          {
            itag: 18,
            mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
            qualityLabel: '360p',
            height: 360,
            bitrate: 400000,
            url: 'https://rr1.googlevideo.com/videoplayback?itag=18',
          },
        ],
      },
    }),
  );
  await realAccountClient(f);
  const stream = await f.account.resolve('W0LiTBNjJ_o', {});
  assert.equal(stream.audioItag, 18);
  assert.equal(stream.audioIncludesVideo, true);
  assert.equal(stream.audioContainer, 'progressive');
  assert.ok(
    f.logs.some((line) =>
      line.includes('described=23 addressed=1 audioOnly=0 hls=false progressive=18'),
    ),
  );
  assert.ok(f.logs.some((line) => line.includes('delivery=progressive audioOnly=false itag=18')));
});

test('A validated CDN redirect supplies the final playback URL and is checked only once', async (t) => {
  const f = fixture(t);
  accountClient(f, async () => validAudioInfo());
  let calls = 0;
  f.setMediaTransport(async () =>
    ++calls === 1
      ? new Response(null, {
          status: 302,
          headers: { location: 'https://rr2.googlevideo.com/videoplayback?itag=140' },
        })
      : new Response(new Uint8Array([1]), {
          status: 206,
          headers: { 'content-type': 'audio/mp4' },
        }),
  );
  const stream = await f.account.resolve('W0LiTBNjJ_o', {});
  assert.equal(stream.url, 'https://rr2.googlevideo.com/videoplayback?itag=140');
  assert.equal(stream.deliveryVerified, true);
  assert.equal(calls, 2);
});

test('Account CDN manifests follow trusted redirects without forwarding credentials', async (t) => {
  const f = fixture(t);
  await realAccountClient(f);
  let requests = [];
  f.setTransport(async (url, init) => {
    requests.push({ url, init });
    return requests.length === 1
      ? new Response(null, {
          status: 302,
          headers: { location: 'https://rr2.googlevideo.com/manifest/hls' },
        })
      : new Response('#EXTM3U');
  });
  assert.equal(
    await (await f.account.fetch('https://rr1.googlevideo.com/manifest/hls')).text(),
    '#EXTM3U',
  );
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, 'https://rr2.googlevideo.com/manifest/hls');
  assert.equal(requests[0].init.redirect, 'manual');
  assert.equal(requests[1].init.redirect, 'manual');
  for (const { init } of requests) {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.headers.get('cookie'), null);
    assert.equal(init.headers.get('authorization'), null);
  }
  requests = [];
  f.setTransport(async (url) => {
    requests.push(url);
    return new Response(null, {
      status: 302,
      headers: { location: 'https://evil.test/?token=secret' },
    });
  });
  await assert.rejects(
    f.account.fetch('https://rr1.googlevideo.com/manifest/hls'),
    (e) => e.cause?.message === 'cdn-redirect',
  );
  assert.equal(requests.length, 1);
  assert.ok(!f.logs.join(' ').includes('secret'));
});

test('A rejected CDN URL gets one fresh account player response without disconnecting', async (t) => {
  const f = fixture(t);
  let players = 0,
    probes = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });
  f.setMediaTransport(async () =>
    ++probes === 1
      ? new Response('Forbidden', { status: 403 })
      : new Response(new Uint8Array([1]), {
          status: 206,
          headers: { 'content-type': 'audio/mp4' },
        }),
  );
  const result = await f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true });
  assert.equal(result.deliveryVerified, true);
  assert.equal(players, 2);
  assert.equal(probes, 2);
  assert.equal(Boolean(f.account.cookieHeader), true);
  assert.ok(f.logs.some((x) => x.includes('AccountRecovery')));
});

test('Persistent CDN rejection has a retry ceiling and recovery cooldown', async (t) => {
  const f = fixture(t);
  let players = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });
  f.setMediaTransport(async () => new Response('Forbidden', { status: 403 }));
  for (let i = 0; i < 3; i++)
    await assert.rejects(
      f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true }),
      (e) => e.cause?.message === 'cdn-http-403',
    );
  assert.equal(players, 6);
  assert.equal(Boolean(f.account.cookieHeader), true);

  assert.equal(f.logs.filter((x) => x.includes('Refreshing player and network route')).length, 1);
});

test('Speculative account resolution cannot reset the player cache or consume playback recovery', async (t) => {
  const f = fixture(t);
  let players = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });
  f.setMediaTransport(async () => new Response('Forbidden', { status: 403 }));
  await assert.rejects(f.account.resolve('W0LiTBNjJ_o', {}));
  assert.equal(players, 1);
  assert.ok(!f.logs.some((x) => x.includes('Refreshing player and network route')));
  await assert.rejects(f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true }));
  assert.equal(players, 3);
  assert.equal(Boolean(f.account.cookieHeader), true);
});

test('Concurrent active CDN failures share recovery instead of clearing each others connection state', async (t) => {
  const f = fixture(t);
  let players = 0,
    probes = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });
  f.setMediaTransport(async () =>
    ++probes <= 2
      ? new Response('Forbidden', { status: 403 })
      : new Response(new Uint8Array([1]), {
          status: 206,
          headers: { 'content-type': 'audio/mp4' },
        }),
  );
  const result = await Promise.all([
    f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true }),
    f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true }),
  ]);
  assert.ok(result.every((stream) => stream.deliveryVerified));
  assert.equal(players, 4);
  assert.equal(probes, 4);
  assert.equal(f.logs.filter((x) => x.includes('Refreshing player and network route')).length, 1);
});

test('CDN 403 can recover through the signed-in watch page for the same recording', async (t) => {
  const f = fixture(t);
  let players = 0,
    pages = 0,
    probes = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });
  f.setWatchTransport(async (url, init) => {
    pages++;
    assert.equal(new URL(url).searchParams.get('v'), 'W0LiTBNjJ_o');
    assert.match(init.headers.get('cookie'), /SAPISID=synthetic/);
    return new Response(
      '<script>var ytInitialPlayerResponse = ' +
        JSON.stringify({
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: 'W0LiTBNjJ_o', lengthSeconds: '106' },
          streamingData: {
            formats: [
              {
                itag: 18,
                mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                bitrate: 400000,
                url: 'https://rr1.googlevideo.com/videoplayback?itag=18&c=WEB',
              },
            ],
          },
        }) +
        ';</script>',
      { headers: { 'content-type': 'text/html' } },
    );
  });
  f.setMediaTransport(async (url, init) => {
    probes++;
    assert.equal(init.credentials, 'omit');
    assert.equal(new Headers(init.headers).get('cookie'), null);
    if (probes === 1) return new Response('Forbidden', { status: 403 });
    assert.match(new Headers(init.headers).get('user-agent'), /Safari/);
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 206,
      headers: { 'content-type': 'video/mp4' },
    });
  });
  const stream = await f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true });
  assert.equal(stream.deliveryVerified, true);
  assert.equal(players, 1);
  assert.equal(pages, 1);
  assert.equal(probes, 2);
  assert.equal(Boolean(f.account.cookieHeader), true);
  assert.ok(f.logs.some((x) => x.includes('AccountWatch')));
  assert.ok(!f.logs.join(' ').includes('synthetic'));
});

test('A watch-page fallback never substitutes a different recording', async (t) => {
  const f = fixture(t);
  let pages = 0,
    players = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });
  f.setWatchTransport(async () => {
    pages++;
    return new Response(
      '<script>ytInitialPlayerResponse = {"videoDetails":{"videoId":"anotherVideo"},"playabilityStatus":{"status":"OK"}};</script>',
      { headers: { 'content-type': 'text/html' } },
    );
  });
  f.setMediaTransport(async () => new Response('Forbidden', { status: 403 }));
  await assert.rejects(
    f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true }),
    (e) => e.cause?.message === 'cdn-http-403',
  );
  assert.equal(pages, 1);
  assert.equal(players, 2);
});

test('A cache-reset cooldown cannot suppress the signed watch fallback on the next playback', async (t) => {
  const f = fixture(t);
  let players = 0,
    pages = 0,
    probes = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });
  f.account.lastDeliveryRecoveryAt = Date.now();
  f.setWatchTransport(async () => {
    pages++;
    return new Response(
      '<script>ytInitialPlayerResponse = ' +
        JSON.stringify({
          playabilityStatus: { status: 'OK' },
          videoDetails: { videoId: 'W0LiTBNjJ_o' },
          streamingData: {
            formats: [
              {
                itag: 18,
                mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
                bitrate: 400000,
                url: 'https://rr1.googlevideo.com/videoplayback?itag=18&c=WEB',
              },
            ],
          },
        }) +
        ';</script>',
      { headers: { 'content-type': 'text/html' } },
    );
  });
  f.setMediaTransport(async () =>
    ++probes === 1
      ? new Response('Forbidden', { status: 403 })
      : new Response(new Uint8Array([1]), {
          status: 206,
          headers: { 'content-type': 'video/mp4' },
        }),
  );
  const result = await f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true });
  assert.equal(result.deliveryVerified, true);
  assert.equal(players, 1);
  assert.equal(pages, 1);
  assert.equal(probes, 2);
  assert.ok(!f.logs.some((x) => x.includes('Refreshing player and network route')));
  assert.ok(f.logs.some((x) => x.includes('cacheReset=false')));
});

function fastWatchResponse(videoId) {
  return new Response(
    '<script>ytInitialPlayerResponse = ' +
      JSON.stringify({
        playabilityStatus: { status: 'OK' },
        videoDetails: { videoId, lengthSeconds: '106' },
        streamingData: {
          formats: [
            {
              itag: 18,
              mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
              bitrate: 400000,
              url: 'https://rr1.googlevideo.com/videoplayback?itag=18&c=WEB&route=watch',
            },
          ],
        },
      }) +
      ';</script>',
    { headers: { 'content-type': 'text/html' } },
  );
}
const fastMediaResponse = (url) =>
  new URL(url).searchParams.get('route') === 'watch'
    ? new Response(new Uint8Array([1, 2, 3]), {
        status: 206,
        headers: { 'content-type': 'video/mp4' },
      })
    : new Response('Forbidden', { status: 403 });

test('Speculative preparation resolves a verified watch stream without spending active playback recovery', async (t) => {
  const f = fixture(t);
  let players = 0,
    pages = 0,
    probes = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });
  f.setWatchTransport(async (url) => {
    pages++;
    return fastWatchResponse(new URL(url).searchParams.get('v'));
  });
  f.setMediaTransport(async (url) => {
    probes++;
    return fastMediaResponse(url);
  });
  const stream = await f.account.resolve('W0LiTBNjJ_o', {});
  assert.equal(stream.deliveryVerified, true);
  assert.equal(players, 1);
  assert.equal(pages, 1);
  assert.equal(probes, 2);
  assert.equal(f.account.lastDeliveryRecoveryAt, 0);
  assert.ok(!f.logs.some((line) => line.includes('Refreshing player and network route')));
  assert.equal(Boolean(f.account.cookieHeader), true);
});

test('A verified watch route skips the rejected player API and its CDN probe on the next recording', async (t) => {
  const f = fixture(t);
  let players = 0,
    pages = 0,
    probes = 0;
  accountClient(f, async (id) => {
    players++;
    return { ...validAudioInfo(), basic_info: { id, duration: 106 } };
  });
  f.setWatchTransport(async (url) => {
    pages++;
    return fastWatchResponse(new URL(url).searchParams.get('v'));
  });
  f.setMediaTransport(async (url) => {
    probes++;
    return fastMediaResponse(url);
  });
  await f.account.resolve('W0LiTBNjJ_o', {});
  const first = { players, pages, probes };
  const stream = await f.account.resolve('ph9KP2_lT5Q', { allowSessionRecovery: true });
  assert.equal(stream.deliveryVerified, true);
  assert.equal(players, first.players);
  assert.equal(pages, first.pages + 1);
  assert.equal(probes, first.probes + 1);
  assert.ok(f.logs.some((line) => line.includes('track=ph9KP2_lT5Q via=watch attempts=1')));
  assert.equal(f.account.lastDeliveryRecoveryAt, 0);
});

test('A preferred watch route falls back to the same recording player when its CDN stops working', async (t) => {
  const f = fixture(t);
  let players = 0,
    pages = 0,
    watchWorks = true;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });
  f.setWatchTransport(async (url) => {
    pages++;
    return fastWatchResponse(new URL(url).searchParams.get('v'));
  });
  f.setMediaTransport(async (url) =>
    watchWorks
      ? fastMediaResponse(url)
      : new URL(url).searchParams.get('route') === 'watch'
        ? new Response('Forbidden', { status: 403 })
        : new Response(new Uint8Array([1]), {
            status: 206,
            headers: { 'content-type': 'audio/mp4' },
          }),
  );
  await f.account.resolve('W0LiTBNjJ_o', {});
  watchWorks = false;
  const stream = await f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true });
  assert.equal(stream.deliveryVerified, true);
  assert.equal(players, 2);
  assert.equal(pages, 2);
  assert.equal(f.account.preferredWatchUntil, 0);
  assert.ok(f.logs.some((line) => line.includes('Trying player API after CDN 403')));
});

test('An expired route preference and a changed account cannot reuse an old watch preference', async (t) => {
  const f = fixture(t);
  let players = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });

  f.account.preferredWatchUntil = Date.now() - 1;
  await f.account.resolve('W0LiTBNjJ_o', {});
  assert.equal(players, 1);
  f.account.preferredWatchUntil = Date.now() + 300000;
  f.setCookies(['SAPISID', 'SID'].map((name) => ({ name, value: 'different-synthetic' })));

  assert.equal(f.account.preferredWatchUntil, 0);
});

test('Watch preference does not convert per-recording age restrictions into another playback route', async (t) => {
  const f = fixture(t);
  let players = 0;
  accountClient(f, async () => {
    players++;
    return validAudioInfo();
  });

  f.account.preferredWatchUntil = Date.now() + 300000;
  f.setWatchTransport(
    async () =>
      new Response(
        '<script>ytInitialPlayerResponse = ' +
          JSON.stringify({
            videoDetails: { videoId: 'W0LiTBNjJ_o' },
            playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' },
          }) +
          ';</script>',
        { headers: { 'content-type': 'text/html' } },
      ),
  );
  await assert.rejects(
    f.account.resolve('W0LiTBNjJ_o', { allowSessionRecovery: true }),
    /YOUTUBE_AUDIO_AGE_RESTRICTED/,
  );
  assert.equal(players, 0);
});

test('Account bootstrap recovers a player-script failure using a signed local client and watch page', async (t) => {
  const f = fixture(t),
    { Innertube } = await import('youtubei.js');
  f.setCookies(['SAPISID', 'SID'].map((name) => ({ name, value: 'synthetic' })));

  const calls = [];
  t.mock.method(Innertube, 'create', async (options) => {
    calls.push(options);
    if (calls.length === 1)
      throw Object.assign(new Error('Failed to get player data'), { name: 'PlayerError' });
    return {
      session: {},
      actions: {},
      getBasicInfo: () => assert.fail('Recovered bootstrap must use the signed watch response'),
    };
  });
  let watches = 0;
  f.account.getWatchInfo = async () => {
    watches++;
    return { info: validAudioInfo(), player: undefined };
  };
  const result = await f.account.resolve('W0LiTBNjJ_o', {});
  assert.ok(result.url);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].retrieve_player, false);
  assert.equal(calls[1].generate_session_locally, true);
  assert.equal(calls[1].retrieve_innertube_config, false);
  assert.ok(calls[1].cookie.includes('SAPISID=synthetic'));
  assert.equal(watches, 1);
  assert.equal(Boolean(f.account.cookieHeader), true);
});

test('Account bootstrap never treats a real network or access error as a player-script recovery', async (t) => {
  const f = fixture(t),
    { Innertube } = await import('youtubei.js');
  f.setCookies(['SAPISID', 'SID'].map((name) => ({ name, value: 'synthetic' })));

  let calls = 0;
  t.mock.method(Innertube, 'create', async () => {
    calls++;
    throw new TypeError('fetch failed');
  });
  await assert.rejects(f.account.getClient(), /fetch failed/);
  assert.equal(calls, 1);
  t.mock.method(Innertube, 'create', async () => {
    calls++;
    throw new Error('YOUTUBE_AUDIO_LOGIN_REQUIRED');
  });
  await assert.rejects(f.account.getClient(), /YOUTUBE_AUDIO_LOGIN_REQUIRED/);
  assert.equal(calls, 2);
});

test('Refresh reports a client failure without accusing the internet or deleting the signed-in account', async (t) => {
  const f = fixture(t);
  f.setCookies(['SAPISID', 'SID'].map((name) => ({ name, value: 'synthetic' })));

  f.account.getClient = async () => {
    throw new TypeError('Invalid client bootstrap');
  };
  const status = await f.account.refresh();
  assert.ok(f.account.cookieHeader);
  assert.match(status.error, /не смог подготовить/);
  assert.doesNotMatch(status.error, /проверьте соединение/i);
});

test('Warm-up is limited to connected accounts and does not request playback', async (t) => {
  const f = fixture(t);
  let starts = 0;
  f.account.getClient = async () => {
    starts++;
    throw Error('offline');
  };
  f.account.warmUp();
  assert.equal(starts, 0);
  f.setCookies(['SAPISID', 'SID'].map((name) => ({ name, value: 'synthetic' })));
  f.account.warmUp();
  await Promise.resolve();
  assert.equal(starts, 1);
});
