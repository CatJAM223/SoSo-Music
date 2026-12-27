import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseManager } from './fixtures/library/index.ts';

const track = {
  id: 'yt_checkpoint',
  title: 'Checkpoint',
  artist: { name: 'Artist' },
  album: { title: '' },
  duration: 120,
  source: 'youtube',
  preview: '',
};

test('Duplicate and older desktop checkpoints do not change SQLite or advance the revision', async (t) => {
  const db = new DatabaseManager(':memory:');
  await db.init();
  t.after(() => db.db?.close());
  const checkpoint = { sessionId: 'one', track, playedSeconds: 100, completed: true };
  db.recordPlaybackSession(checkpoint);
  const changes = () => Number(db.db.exec('SELECT total_changes()')[0].values[0][0]);
  const before = changes();
  const revision = db.getChangeRevision();
  for (let i = 0; i < 100; i++)
    db.recordPlaybackSession(
      i % 2 ? checkpoint : { ...checkpoint, playedSeconds: 5, completed: false },
    );
  assert.equal(changes(), before);
  assert.equal(db.getChangeRevision(), revision);
  db.recordPlaybackSession({ ...checkpoint, playedSeconds: 105, skipped: true });
  assert.equal(db.getChangeRevision(), revision + 1);
  const stats = db.getStatsSummary();
  assert.equal(stats.measuredSeconds, 105);
  assert.equal(stats.totalPlays, 1);
  assert.equal(stats.totalCompletions, 1);
  assert.equal(db.db.exec('SELECT skip_count FROM track_scrobbles')[0].values[0][0], 1);
});

test('Quit checkpoints exclude uncommitted changes and persist the last committed play', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soso-db-generation-'));
  const file = path.join(dir, 'state.sqlite');
  const db = new DatabaseManager(file);
  db.init();
  t.after(() => {
    db.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const checkpoint = { sessionId: 'last', track, playedSeconds: 45 };
  db.recordPlaybackSession(checkpoint);
  db.flushPending();
  const before = fs.readFileSync(file + '.bak');
  db.db.run('BEGIN; DELETE FROM playback_sessions');
  assert.throws(() => db.flushPending(), /Uncommitted/);
  assert.deepEqual(fs.readFileSync(file + '.bak'), before);
  db.db.run('ROLLBACK');
  db.recordPlaybackSession({ ...checkpoint, playedSeconds: 95 });
  db.flushPending();
  for (const path of [file, file + '.bak']) {
    const copy = new DatabaseManager(path);
    copy.init();
    try {
      assert.equal(copy.getStatsSummary().measuredSeconds, 95);
      assert.equal(copy.getStatsSummary().totalPlays, 1);
    } finally {
      copy.db.close();
    }
  }
});
