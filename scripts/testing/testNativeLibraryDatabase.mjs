import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildServices } from '../tauri/buildServices.mjs';
import { LibraryServiceReader } from '../../src/desktop/main/db/index.ts';
import { DatabaseManager } from '../../tests/fixtures/library/index.ts';
import { loadNativeLibrary } from '../../tests/fixtures/library/nativeLibrary.ts';
import { openLibraryReader } from '../../src/desktop/main/db/nativeLibrary.ts';
import { initializeRustCompute } from '../../src/shared/compute/rustCore.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const runtime = path.resolve(
  root,
  process.env.SOSO_TEST_NATIVE_RUNTIME || 'native/library-db/target/test-runtime',
);
const native = loadNativeLibrary(runtime);
assert.equal(
  await initializeRustCompute(await fs.readFile(path.join(root, 'public/compute/soso-core.wasm'))),
  true,
);

test('Native catalog returns verified provider aliases in batch order without changing the schema', async (t) => {
  const db = new DatabaseManager(':memory:', native);
  await db.init();
  t.after(() => db.getDb().close());
  const track = {
    id: 'yt_original',
    source: 'youtube',
    title: 'Silver River',
    artist: { name: 'Example' },
    duration: 182,
  };
  const other = { ...track, id: 'sc_45', source: 'soundcloud' };
  assert.ok(db.recordings.link(track, other));
  const rows = db.recordings.identify([track, { ...track, id: 'yt_unknown' }, other], true);
  assert.deepEqual(
    rows.map((row) => row.recordingAliases),
    [['sc_45'], undefined, ['yt_original']],
  );
  assert.equal(rows[0].recordingId, rows[2].recordingId);
  assert.equal(db.recordings.identify([track])[0].recordingAliases, undefined);
});

test('Sidecar library reads use the same Rust queries as the desktop commands', async (t) => {
  const database = new DatabaseManager(':memory:', native);
  await database.init();
  const connection = database.getDb();
  t.after(() => connection.close());
  database.toggleLikeTrack({ deezer_id: 'sc_1234', title: 'Saved', artist: 'Example' });
  database.dislikeTrack({ id: 'yt_testtrack01', title: 'Hidden', artist: 'Example' });
  database.toggleFollowArtist({ id: 'artist', name: 'Example' });
  const policy = database.setTasteExcluded({ scope: 'playlist', id: 'later', excluded: true });

  const reader = new LibraryServiceReader(connection);
  const bypass = () => assert.fail('Read bypassed the native library command');
  const exec = t.mock.method(connection, 'exec', bypass);
  const prepare = t.mock.method(connection, 'prepare', bypass);
  assert.deepEqual(reader.getTastePolicy(), policy);
  assert.deepEqual(
    reader.getLikedTracks().map((row) => row.deezer_id),
    ['sc_1234'],
  );
  assert.deepEqual(reader.getDislikedTrackIds(), ['yt_testtrack01']);
  assert.equal(reader.getFollowedArtists()[0].name, 'Example');
  assert.deepEqual(connection.libraryTasteCandidates(), [
    { id: 'sc_1234', title: 'Saved', artist: 'Example', liked: true },
  ]);
  assert.equal(exec.mock.callCount() + prepare.mock.callCount(), 0);
});

test(
  'Tauri sidecar reloads the committed genre summary and Wave taste after a track exclusion',
  { timeout: 15_000 },
  async (t) => {
    const scratch = path.join(root, 'scratch');
    await fs.mkdir(scratch, { recursive: true });
    const profile = await fs.mkdtemp(path.join(scratch, 'tauri-wave-profile-'));
    t.after(() => fs.rm(profile, { recursive: true, force: true }));
    const sidecar = path.join(profile, 'services.cjs');
    await Promise.all([
      buildServices(profile),
      fs.copyFile(path.join(runtime, 'library-db.node'), path.join(profile, 'library-db.node')),
      fs.copyFile(
        path.join(root, 'public/compute/soso-core.wasm'),
        path.join(profile, 'soso-core.wasm'),
      ),
    ]);
    const bundled = await fs.readFile(sidecar, 'utf8');
    assert.doesNotMatch(
      bundled,
      /loadSqliteRuntime|writeDurableSnapshot|getRowsModified|create_function|toggleLikeTrack\(|recordPlaybackSession\(|sql-wasm\.wasm/,
    );
    const adapter = await import(pathToFileURL(path.join(profile, 'youtubeAccountClient.cjs')));
    assert.equal(typeof adapter.createYouTubeAccountClient, 'function');
    assert.equal(typeof adapter.createYouTubeAccountPlayer, 'function');
    assert.equal(typeof adapter.parseYouTubeAccountWatchInfo, 'function');
    const database = new DatabaseManager(path.join(profile, 'soso_music.sqlite'), native);
    await database.init();
    const track = { deezer_id: 'sc_12345678', title: 'Signal', artist: 'Fixture', duration: 180 };
    database.toggleLikeTrack(track);
    database
      .getDb()
      .run('INSERT INTO library_genre_tags VALUES (?,?,?)', [
        '["fixture","signal"]',
        '["rock"]',
        42,
      ]);
    const worker = spawn(process.execPath, [sidecar, profile, profile], {
      stdio: ['pipe', 'pipe', 'inherit'],
      signal: t.signal,
      windowsHide: true,
    });
    const exited = once(worker, 'close');
    const packets = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
    async function nextPacket(matches) {
      for (let line = await packets.next(); !line.done; line = await packets.next()) {
        const packet = JSON.parse(line.value);
        if (packet.error || matches(packet)) return packet;
      }
      throw Error('Tauri sidecar exited before replying');
    }
    const send = (packet) => worker.stdin.write(JSON.stringify(packet) + '\n');
    const request = async (id, channel = 'tastePolicy:profile') => {
      send({ id, owner: 'main', channel, args: [], missing: [] });
      const reply = await nextPacket((packet) => packet.id === id);
      assert.equal(reply.error, undefined);
      return reply.result;
    };
    try {
      const ready = await nextPacket((packet) => packet.ready);
      assert.equal(ready.ready, true, ready.error);
      assert.deepEqual(
        (await request(1)).likes.map((like) => like.deezer_id),
        [track.deezer_id],
      );
      const report = await request(2, 'libraryTaste:status');
      assert.equal(report.totalTracks, 1);
      assert.equal(report.matchedTracks, 1);
      assert.equal(report.updatedAt, 42);
      assert.deepEqual(report.genres, [{ name: 'rock', tracks: 1, share: 1 }]);

      const policy = database.setTasteExcluded({
        scope: 'track',
        id: 'yt_testtrack01',
        label: track.title,
        excluded: true,
        recording: { title: track.title, artist: track.artist, duration: track.duration },
      });
      send({ notice: 'library:changed', tasteChanged: true });
      const updated = await request(3);
      assert.equal(updated.revision, policy.revision);
      assert.deepEqual(updated.likes, []);
      assert.deepEqual(updated.waveSeeds, []);
      // Genre analysis excludes explicitly ignored track IDs. Wave also filters verified copies.
      assert.equal((await request(4, 'libraryTaste:status')).matchedTracks, 1);
      database.setTasteExcluded({
        scope: 'track',
        id: track.deezer_id,
        label: track.title,
        excluded: true,
      });
      send({ notice: 'library:changed', tasteChanged: true });
      const excluded = await request(5, 'libraryTaste:status');
      assert.equal(excluded.totalTracks, 0);
      assert.deepEqual(excluded.genres, []);
      await verifyPlaybackRecovery(send, nextPacket);
    } finally {
      worker.stdin.end();
      await exited;
      await database.flushPending();
      database.getDb().close();
    }
  },
);

// Exercise the bundled Tauri handlers with deterministic native responses.
async function verifyPlaybackRecovery(send, nextPacket) {
  const url = 'https://test.googlevideo.com/videoplayback?itag=140';
  send({
    id: 6,
    owner: 'main',
    channel: 'music:getFullStreamUrl',
    args: [
      { id: 'yt_testtrack01', source: 'youtube', title: 'Signal', artist: 'Fixture' },
      { forceRefresh: true, allowSessionRecovery: true },
    ],
    missing: [],
  });
  const events = [];
  let attempts = 0;
  for (let i = 0; i < 12; i++) {
    const packet = await nextPacket(
      (p) => p.id === 6 || p.operation || p.event === 'music:youtubeSessionReset',
    );
    assert.equal(packet.error, undefined);
    if (packet.id === 6) {
      assert.equal(packet.result, url);
      assert.deepEqual(events, ['recover', 'challenge', 'reset', 'retry']);
      return;
    }
    if (packet.event) {
      assert.equal(packet.target, 'main');
      events.push('reset');
      continue;
    }
    if (packet.operation === 'provider:recover') {
      events.push('recover');
      send({ nativeId: packet.nativeId, result: { refreshed: true } });
      continue;
    }
    assert.equal(packet.operation, 'provider:fetch');
    let body = { visitorData: 'fixture' };
    if (new URL(packet.url).pathname.endsWith('/player')) {
      const challenge = attempts++ === 0;
      events.push(challenge ? 'challenge' : 'retry');
      body = challenge
        ? {
            playabilityStatus: {
              status: 'LOGIN_REQUIRED',
              reason: 'Sign in to confirm you are not a bot',
            },
          }
        : {
            playabilityStatus: { status: 'OK' },
            streamingData: {
              adaptiveFormats: [{ itag: 140, mimeType: 'audio/mp4', bitrate: 128000, url }],
            },
          };
    }
    send({
      nativeId: packet.nativeId,
      result: {
        status: 200,
        headers: [],
        url: packet.url,
        redirected: false,
        body: Buffer.from(JSON.stringify(body)).toString('base64'),
      },
    });
  }
  assert.fail('Unexpected provider request loop');
}

test('Tauri reopens a legacy library, sees committed changes on disk, and recovers from its backup', async () => {
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch, { recursive: true });
  const profile = await fs.mkdtemp(path.join(scratch, 'native-sqlite-'));
  const filename = path.join(profile, 'soso_music.sqlite');
  const oldTrack = {
    deezer_id: 'sc_41234567890',
    title: 'Старая запись',
    artist: 'Исполнитель',
    duration: 120,
  };
  const newTrack = {
    deezer_id: 'yt_Qz4AXDLfR0A',
    title: 'Новая запись',
    artist: 'Исполнитель',
    duration: 90,
  };

  let library = new DatabaseManager(filename);
  await library.init();
  library.toggleLikeTrack(oldTrack);
  const playlist = library.createPlaylist('Старый плейлист');
  library.addTrackToPlaylist(playlist.id, oldTrack);
  library
    .getDb()
    .run('UPDATE playlists SET name = ? WHERE id = ?', ['Ïðèâåò &amp; 123', playlist.id]);
  library.addListeningHistory({ ...oldTrack, track_id: oldTrack.deezer_id });
  const search = { kind: 'playlists', query: 'привет & 123' };
  assert.equal(library.getLibraryPage(search).items.length, 1);
  const original = library.exportData();
  await library.flushPending();
  library.getDb().close();

  library = new DatabaseManager(filename, native);
  await library.init();
  assert.equal(library.getPersistenceStatus().state, 'ready');
  assert.deepEqual(library.exportData().stats, original.stats);
  assert.equal(library.getLibraryPage(search).items.length, 1);
  assert.equal(library.getListeningHistory()[0].title, oldTrack.title);

  library.toggleLikeTrack(newTrack);
  library.addTrackToPlaylist(playlist.id, newTrack);
  library.addListeningHistory({ ...newTrack, track_id: newTrack.deezer_id });
  library.recordPlaybackSession({
    sessionId: 'native-new',
    playedSeconds: newTrack.duration,
    track: { ...newTrack, id: newTrack.deezer_id },
    completed: true,
  });
  assert.ok(library.getScrobbledTopArtists().length);
  const sidecar = new LibraryServiceReader(openLibraryReader(runtime, filename));
  try {
    assert.equal(sidecar.getLikedTracks().length, 2);
    assert.equal(sidecar.db.run, undefined);
    assert.throws(() => sidecar.db.exec('DELETE FROM liked_tracks'), /readonly/i);
  } finally {
    sidecar.db.close();
  }
  const readonly = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(readonly.prepare('SELECT COUNT(*) AS n FROM liked_tracks').get().n, 2);
    assert.equal(
      readonly
        .prepare('SELECT COUNT(*) AS n FROM playlist_tracks WHERE playlist_id=?')
        .get(playlist.id).n,
      2,
    );
  } finally {
    readonly.close();
  }
  await library.flushPending();
  library.getDb().close();

  library = new DatabaseManager(filename, native);
  await library.init();
  assert.equal(library.getLikedTracks().length, 2);
  assert.equal(library.getPlaylistTracks(playlist.id).length, 2);
  assert.equal(library.getListeningHistory().length, 2);
  await library.flushPending();
  library.getDb().close();

  const damaged = 'test fixture for a damaged primary library';
  await fs.writeFile(filename, damaged);
  library = new DatabaseManager(filename, native);
  await library.init();
  assert.equal(library.getPersistenceStatus().state, 'recovered');
  assert.equal(library.isTrackLiked(newTrack.deezer_id), true);
  assert.equal(library.getPlaylistTracks(playlist.id).length, 2);
  const kept = (await fs.readdir(profile)).find((name) =>
    name.startsWith('soso_music.sqlite.corrupt.'),
  );
  assert.ok(kept);
  assert.equal(await fs.readFile(path.join(profile, kept), 'utf8'), damaged);
  await library.flushPending();
  library.getDb().close();
});

test('A legacy disk library retains past plays and shares neutral feedback with the read-only sidecar', async () => {
  const scratch = path.join(root, 'scratch');
  await fs.mkdir(scratch, { recursive: true });
  const filename = path.join(
    await fs.mkdtemp(path.join(scratch, 'native-taste-')),
    'library.sqlite',
  );
  const checkpoint = {
    sessionId: 'old',
    track: { id: 'yt_old', title: 'Old', artist: { name: 'First' }, duration: 120 },
    playedSeconds: 31,
  };
  const legacy = new DatabaseManager(filename, native);
  await legacy.init();
  try {
    legacy.recordPlaybackSession(checkpoint);
    await legacy.flushPending();
  } finally {
    legacy.getDb().close();
  }
  const file = new DatabaseSync(filename);
  try {
    file.exec('ALTER TABLE playback_sessions DROP COLUMN taste_neutral');
  } finally {
    file.close();
  }
  const writer = new DatabaseManager(filename, native);
  await writer.init();
  try {
    assert.equal(writer.getPersistenceStatus().state, 'ready');
    const final = {
      ...checkpoint,
      sessionId: 'new',
      track: { ...checkpoint.track, id: 'yt_new', title: 'New', artist: { name: 'Second' } },
      tasteNeutral: true,
    };
    writer.recordPlaybackSession(final);
    writer.recordPlaybackSession(final);
    await writer.flushPending();
    const reader = new DatabaseManager(filename, loadNativeLibrary(runtime, true));
    await reader.init();
    try {
      assert.deepEqual(
        reader.getWaveTasteTracks().map((t) => t.id),
        ['yt_old'],
      );
      assert.deepEqual(
        reader
          .getDb()
          .exec('SELECT session_id, taste_neutral FROM playback_sessions ORDER BY session_id')[0]
          .values,
        [
          ['new', 1],
          ['old', 0],
        ],
      );
      assert.equal(reader.getStatsSummary().totalPlays, 2);
    } finally {
      reader.getDb().close();
    }
  } finally {
    writer.getDb().close();
  }
});

test('Rust connections preserve bindings and roll back failed library imports', async () => {
  const library = new DatabaseManager(':memory:', native);
  await library.init();
  try {
    const database = library.getDb();
    const statement = database.prepare(
      'SELECT :value AS item UNION ALL SELECT 1 UNION ALL SELECT 2',
    );
    try {
      statement.bind({ ':value': new Uint8Array([0, 27, 255]) });
      assert.equal(statement.step(), true);
      assert.deepEqual(statement.getAsObject(), { item: new Uint8Array([0, 27, 255]) });
      assert.equal(statement.step(), true);
      assert.deepEqual(statement.get(), [1]);
      assert.equal(statement.step(), true);
      assert.deepEqual(statement.get(), [2]);
      assert.equal(statement.step(), false);
    } finally {
      statement.free();
    }
    const invalid = { data: { playlists: [{ id: 'temporary', name: 'Temporary' }, null] } };
    assert.equal(library.importData(invalid).success, false);
    assert.equal(library.getPlaylists().length, 0);
    assert.equal(
      library.importData({ data: { playlists: [{ id: 'valid', name: 'Valid' }] } }).success,
      true,
    );
    assert.equal(library.getPlaylists().length, 1);
  } finally {
    library.getDb().close();
  }
});
