import test from 'node:test';
import assert from 'node:assert/strict';
import { creditListeningTime, playedMediaDelta } from '../src/shared/utils/listeningTime.ts';
import { DatabaseManager } from './fixtures/library/index.ts';

test('Listening time counts audio progress, but excludes pauses and seeks', () => {
  assert.ok(Math.abs(playedMediaDelta(10, 11.1, 1.1, 1, true, false) - 1.1) < 1e-9);
  assert.equal(playedMediaDelta(11, 20, 0.2, 1, true, false), 0);
  assert.equal(playedMediaDelta(20, 21, 1, 1, false, false), 0);
  assert.equal(playedMediaDelta(20, 21, 1, 1, true, true), 0);
  assert.equal(playedMediaDelta(20, 5, 1, 1, true, false), 0);
});

test('Desktop playback sessions keep actual seconds and count completion and skip once', async (t) => {
  const db = new DatabaseManager(':memory:');
  t.after(() => db.db?.close());
  await db.init();
  const track = {
    id: 'actual-time-test',
    title: 'A track',
    artist: { name: 'An artist' },
    album: { title: '' },
    duration: 100,
    preview: '',
  };
  db.recordPlaybackSession({ sessionId: 'one', track, playedSeconds: 7 });
  db.recordPlaybackSession({ sessionId: 'one', track, playedSeconds: 82, completed: true });
  db.recordPlaybackSession({ sessionId: 'one', track, playedSeconds: 82, completed: true });
  db.recordPlaybackSession({ sessionId: 'two', track, playedSeconds: 3, skipped: true });
  db.addListeningHistory({ track_id: track.id, title: track.title, artist: track.artist.name });
  db.addListeningHistory({ track_id: track.id, title: track.title, artist: track.artist.name });
  const stats = db.getStatsSummary();
  assert.equal(stats.measuredSeconds, 85);
  assert.equal(stats.todaySeconds, 85);
  assert.equal(stats.weekly?.measuredSeconds, 85);
  assert.equal(stats.weekly?.plays, 1);
  assert.equal(stats.weekly?.topTracks[0].play_count, 1);
  assert.equal(stats.totalPlays, 1);
  assert.equal(stats.totalCompletions, 1);
  assert.equal(stats.completionRate, 100);
  assert.equal(stats.topTracks[0].play_count, 1);
  const row = db.db.exec(
    "SELECT skip_count FROM track_scrobbles WHERE track_id = 'actual-time-test'",
  )[0].values[0];
  assert.equal(row[0], 1);
});

test('Weekly statistics exclude old sessions and keep today separate', async (t) => {
  const db = new DatabaseManager(':memory:');
  t.after(() => db.db?.close());
  await db.init();
  const track = {
    id: 'weekly-track',
    title: 'This week',
    artist: { name: 'Artist' },
    album: { title: '' },
    duration: 180,
    preview: '',
  };
  db.recordPlaybackSession({ sessionId: 'week', track, playedSeconds: 94 });
  const old = new Date();
  old.setDate(old.getDate() - 8);
  const progress = { playedSeconds: 0, dailyProgress: [] };
  creditListeningTime(progress, 52, 1, old.getTime());
  db.recordPlaybackSession({ sessionId: 'old', track: { ...track, id: 'old-track' }, ...progress });
  db.addListeningHistory({
    track_id: track.id,
    title: track.title,
    artist: track.artist.name,
    cover_url: 'https://example.com/cover.jpg',
  });
  db.addListeningHistory({ track_id: 'old-track', title: 'Old', artist: 'Other' });
  db.toggleFollowArtist({
    id: 'artist-profile',
    name: 'Artist',
    picture_url: 'https://example.com/artist.jpg',
  });
  db.db.run(
    "UPDATE listening_history SET played_at = datetime('now', '-8 days') WHERE track_id = 'old-track'",
  );
  const stats = db.getStatsSummary();
  assert.equal(stats.totalPlays, 2);
  assert.equal(stats.measuredSeconds, 146);
  assert.equal(stats.todaySeconds, 94);
  assert.equal(stats.weekly?.measuredSeconds, 94);
  assert.equal(stats.weekly?.plays, 1);
  assert.equal(stats.weekly?.uniqueTracks, 1);
  assert.equal(stats.weekly?.topTracks[0].cover_url, 'https://example.com/cover.jpg');
  assert.equal(stats.weekly?.topArtists[0].picture_url, 'https://example.com/artist.jpg');
  assert.deepEqual(
    stats.weekly?.topArtists.map((artist) => artist.artist),
    ['Artist'],
  );
});

test('Brief skips keep time and likes without adding plays. Crossing the threshold credits once', async (t) => {
  const db = new DatabaseManager(':memory:');
  await db.init();
  t.after(() => db.db.close());
  const track = { id: 'yt_a', title: 'A', artist: 'Кино', duration: 120 };
  db.toggleLikeTrack({ deezer_id: track.id, title: track.title, artist: track.artist });
  db.addListeningHistory({ track_id: track.id, title: track.title, artist: track.artist });
  const save = (playedSeconds) =>
    db.recordPlaybackSession({ sessionId: 'a', track, playedSeconds });
  save(0.2);
  save(29.9);
  const early = db.getStatsSummary();
  assert.equal(early.totalPlays, 0);
  assert.equal(early.likedCount, 1);
  assert.equal(early.weekly.likes, 1);
  assert.equal(early.todaySeconds, 29.9);
  assert.equal(early.weekly.plays, 0);
  assert.deepEqual(early.weekly.topTracks, []);
  assert.deepEqual(early.topArtists, []);
  save(30);
  save(30);
  save(15);
  save(45);
  const short = { ...track, id: 'sc_b', artist: ' КИНО ', duration: 20 };
  db.recordPlaybackSession({ sessionId: 'b', track: short, playedSeconds: 9.99 });
  assert.equal(db.getStatsSummary().totalPlays, 1);
  db.recordPlaybackSession({ sessionId: 'b', track: short, playedSeconds: 10 });
  db.recordPlaybackSession({
    sessionId: 'c',
    track,
    playedSeconds: 120,
    completed: true,
    repeated: true,
  });
  const stats = db.getStatsSummary();
  assert.equal(stats.weekly.plays, 3);
  assert.equal(stats.weekly.completions, 1);
  assert.equal(stats.weekly.repeats, 1);
  assert.equal(stats.totalPlays, 3);
  assert.equal(stats.uniqueArtists, 1);
  assert.equal(stats.weekly.uniqueArtists, 1);
  assert.equal(stats.weekly.topArtists[0].plays, 3);
  assert.equal(stats.topArtists[0].sharePercent, 100);
  assert.equal(stats.weekly.uniqueTracks, 2);
  assert.equal(stats.weekly.measuredSeconds, 175);
  db.clearListeningHistory();
  assert.deepEqual(db.getStatsSummary(), stats);
  db.db.run(
    "INSERT OR IGNORE INTO recordings (id,title,artist,duration) VALUES ('rec:linked','A','Кино',120)",
  );
  db.db.run(
    "INSERT OR REPLACE INTO provider_tracks (provider,provider_id,legacy_id,recording_id) VALUES ('youtube','a','yt_a','rec:linked'),('soundcloud','b','sc_b','rec:linked')",
  );
  const linked = db.getStatsSummary();
  assert.equal(linked.uniqueTracks, 1);
  assert.equal(linked.weekly.uniqueTracks, 1);
  assert.equal(linked.topTracks[0].play_count, 3);
  assert.equal(linked.weekly.topTracks[0].play_count, 3);
});

test('Local midnight splits a checkpoint, even with late and duplicate saves', async (t) => {
  const db = new DatabaseManager(':memory:');
  await db.init();
  t.after(() => db.db.close());
  const midnight = new Date().setHours(0, 0, 0, 0);
  const session = {
    sessionId: 'midnight',
    track: { id: 'x', title: 'Night', artist: 'Artist', duration: 90 },
    playedSeconds: 0,
    dailyProgress: [],
  };
  creditListeningTime(session, 15, 1, midnight - 10000);
  db.recordPlaybackSession(session);
  creditListeningTime(session, 15, 1, midnight + 5000);
  const late = structuredClone(session);
  creditListeningTime(session, 3, 1, midnight + 65000);
  db.recordPlaybackSession(session);
  db.recordPlaybackSession(late);
  db.recordPlaybackSession(session);
  const stats = db.getStatsSummary();
  assert.equal(stats.todaySeconds, 8);
  assert.equal(stats.measuredSeconds, 33);
  assert.deepEqual(
    stats.weekly.activity.map((d) => [d.plays, d.measuredSeconds]),
    [
      [1, 25],
      [0, 8],
    ],
  );
});

test('An existing session keeps its play when migrating twice and resaving', async (t) => {
  const db = new DatabaseManager(':memory:');
  await db.init();
  t.after(() => db.db.close());
  db.db.run('ALTER TABLE playback_sessions DROP COLUMN counted');
  db.db.run('ALTER TABLE playback_sessions DROP COLUMN taste_neutral');
  db.db.run(
    "INSERT INTO playback_sessions (session_id,track_id,played_seconds) VALUES ('old','x',3)",
  );
  db.db.run(
    "INSERT INTO track_scrobbles (track_id,title,artist,play_count) VALUES ('x','Old','Artist',4)",
  );
  db.db.migrate();
  db.db.migrate();
  assert.equal(db.db.exec('SELECT taste_neutral FROM playback_sessions')[0].values[0][0], 0);
  db.recordPlaybackSession({
    sessionId: 'old',
    track: { id: 'x', title: 'Old', artist: 'Artist', duration: 100 },
    playedSeconds: 35,
  });
  const stats = db.getStatsSummary();
  assert.equal(stats.totalPlays, 4);
  assert.equal(stats.weekly.plays, 1);
  assert.equal(stats.todaySeconds, 35);
});
