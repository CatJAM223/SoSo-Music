import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fixture, track, waveHarness, dir } from './wave-fixtures.mjs';
import { DatabaseManager } from '../../tests/fixtures/library/index.ts';
import { tasteHistoryScoreSql } from '../../src/desktop/main/services/tastePolicyStore.ts';

const db = new DatabaseManager(':memory:');
await db.init();
const rows = [];
for (const crossfade of [0, 4])
  for (const seconds of crossfade
    ? [114, 115]
    : [0.2, 0.5, 1.99, 2, 5, 6, 17.99, 18, 30, 60, 95, 96, 110, 114, 115, 117, 118, 119]) {
    let now = 0;
    const id = 't' + String(seconds) + 'fade' + crossfade,
      calls = [];
    const f = fixture({ queue: [track(id), track('other')], realCrossfade: true, now: () => now });
    f.props.isScrobblingRef.current = true;
    f.props.waveMoodRef.current = 'default';
    f.props.crossfadeDurationRef.current = crossfade;
    const station = () =>
      waveHarness([[track(id)], [{ ...track('later'), artist: { name: 'New artist' } }]]);
    const active = station();
    await active.api.startWave('default');
    f.props.recordWavePlayback = (...args) => {
      calls.push(args);
      return active.api.recordWavePlayback(...args);
    };
    f.h.render(f.props);
    await f.h.api().playTrack(f.props.queueRef.current[0], undefined, true);
    await f.h.flush();
    assert.ok(f.props.isWaveActiveRef.current);
    for (let step = 1; step < seconds; step++) {
      now = step * 1000;
      f.audio.currentTime = step;
      f.audio.dispatchEvent(new Event('timeupdate'));
    }
    now = seconds * 1000;
    f.audio.currentTime = seconds;
    f.audio.dispatchEvent(new Event('timeupdate'));
    assert.equal(calls.length, 0, 'Automatic transition preceded the manual Next command');
    await f.h.api().nextTrack();
    await f.h.flush();
    const writes = f.statistics.filter((w) => w.track.id === 'yt_' + id);
    for (const w of writes) db.recordPlaybackSession(w);
    const last = writes.at(-1);
    assert.ok(last);
    assert.equal(last.playedSeconds, seconds);
    const score = db.db.exec(
      'SELECT ' + tasteHistoryScoreSql('s') + ' FROM track_scrobbles s WHERE track_id=?',
      [last.track.id],
    )[0].values[0][0];
    assert.equal(calls.length, 1);
    const [song] = calls[0];
    assert.equal(song.id, last.track.id);
    const calc = async (mood) => {
      const w = mood === 'default' ? active : station();
      if (w !== active) {
        await w.api.startWave(mood);
        for (const [item, played, dur, reason] of calls)
          w.api.recordWavePlayback(item, played, dur, reason, mood);
      }
      await w.api.fetchMoreWaveTracks();
      assert.equal(w.errors.length, 0);
      const context = w.calls[1][3];
      assert.equal(w.calls[1][0], mood);
      w.unmount();
      return {
        artist: context.artistFeedback.fixture ?? 0,
        positive: context.positiveTracks.some((t) => t.id === song.id),
        negative: context.skippedTracks.some((t) => t.id === song.id),
      };
    };
    rows.push({
      crossfade,
      seconds,
      events: calls.map((c) => c[3]).join(','),
      tasteNeutral: last.tasteNeutral,
      skipped: last.skipped,
      completed: last.completed,
      score,
      default: await calc('default'),
      discover: await calc('discover'),
    });
    const expected = seconds < 2 ? 0 : seconds < 18 ? -1 : seconds < 96 ? 0 : 4;
    assert.equal(score, expected);
    assert.equal(last.skipped, expected < 0);
    assert.equal(last.completed, expected > 0);
    assert.equal(last.tasteNeutral, expected === 0);
    for (const mode of [rows.at(-1).default, rows.at(-1).discover]) {
      assert.equal(Math.sign(mode.artist), Math.sign(expected));
      assert.equal(mode.positive, expected > 0);
      assert.equal(mode.negative, expected < 0);
    }
    f.h.unmount();
  }
console.table(
  rows.map((x) => ({
    ...x,
    default: x.default.artist,
    discover: x.discover.artist,
    positive: x.default.positive,
    negative: x.default.negative,
  })),
);
fs.writeFileSync(dir + '/observed.json', JSON.stringify(rows, null, 2));
const failures = [];
for (const scenario of ['control', 'failed-intermediate', 'failed-final', 'lost-reply']) {
  let now = 0;
  const target = track(scenario),
    attempts = [];
  const f = fixture({ queue: [target, track('other')], realCrossfade: true, now: () => now });
  f.props.isScrobblingRef.current = true;
  f.props.waveMoodRef.current = 'default';
  let failed = false;
  f.bindings['../bridge/platformBridge'].platformBridge.recordPlaybackSession = async (w) => {
    if (w.track.id !== target.id) return;
    const reject =
      !failed &&
      ((scenario === 'failed-intermediate' && !w.tasteNeutral) ||
        (['failed-final', 'lost-reply'].includes(scenario) && w.tasteNeutral));
    attempts.push({
      seconds: w.playedSeconds,
      skipped: w.skipped,
      tasteNeutral: w.tasteNeutral,
      reject,
    });
    if (reject) {
      failed = true;
      if (scenario === 'lost-reply') {
        db.recordPlaybackSession(w);
        throw Error('simulated lost reply after commit');
      }
      throw Error('simulated write failure before database commit');
    }
    db.recordPlaybackSession(w);
  };
  f.h.render(f.props);
  await f.h.api().playTrack(target);
  await f.h.flush();
  for (const time of [30, 31]) {
    now = time * 1000;
    f.audio.currentTime = time;
    f.audio.dispatchEvent(new Event('timeupdate'));
    await f.h.flush();
  }
  await f.h.api().nextTrack();
  await f.h.flush();
  now += 20000;
  f.audio.currentTime = 20;
  f.audio.dispatchEvent(new Event('timeupdate'));
  await f.h.flush();
  f.h.unmount();
  await new Promise((resolve) => setImmediate(resolve));
  const result = db.db.exec(
    'SELECT p.played_seconds, p.skipped, ' +
      tasteHistoryScoreSql('s') +
      ' FROM track_scrobbles s JOIN playback_sessions p ON p.track_id=s.track_id WHERE s.track_id=?',
    [target.id],
  )[0].values[0];
  const positive = db.getWaveTasteTracks().some((t) => t.id === target.id);
  assert.equal(failed, scenario !== 'control');
  const [savedSeconds, skipped, score] = result;
  assert.deepEqual([savedSeconds, skipped, score, positive], [31, 0, 0, false]);
  assert.equal(
    attempts.filter((a) => a.tasteNeutral).length,
    ['failed-final', 'lost-reply'].includes(scenario) ? 2 : 1,
  );
  assert.equal(
    db.db.exec('SELECT play_count FROM track_scrobbles WHERE track_id=?', [target.id])[0]
      .values[0][0],
    1,
  );
  failures.push({ scenario, attempts, savedSeconds, skipped, score, positive });
}
console.log(JSON.stringify(failures));
fs.writeFileSync(dir + '/failures.json', JSON.stringify(failures, null, 2));
db.db.close();
console.log(dir);
