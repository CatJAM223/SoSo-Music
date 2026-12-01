import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseManager } from '../src/desktop/main/db/index.ts';

const track = {
  id: 'yt_checkpoint',
  title: 'Checkpoint',
  artist: { name: 'Artist' },
  album: { title: '' },
  duration: 120,
  source: 'youtube',
  preview: '',
};

test('Duplicate and older desktop checkpoints perform no SQLite writes or full database exports', async (t) => {
  const db = new DatabaseManager(':memory:');
  await db.init();
  t.after(() => db.db?.close());
  const checkpoint = { sessionId: 'one', track, playedSeconds: 10, completed: true };
  db.recordPlaybackSession(checkpoint);
  const changes = () => Number(db.db.exec('SELECT total_changes()')[0].values[0][0]);
  const before = changes();
  let exports = 0;
  db.save = () => {
    exports++;
  };
  for (let i = 0; i < 100; i++)
    db.recordPlaybackSession(
      i % 2 ? checkpoint : { ...checkpoint, playedSeconds: 5, completed: false },
    );
  assert.equal(changes(), before);
  assert.equal(exports, 0);
  db.recordPlaybackSession({ ...checkpoint, playedSeconds: 15, skipped: true });
  assert.equal(exports, 1);
  const stats = db.getStatsSummary();
  assert.equal(stats.measuredSeconds, 15);
  assert.equal(stats.totalPlays, 1);
  assert.equal(stats.totalCompletions, 1);
  assert.equal(db.db.exec('SELECT skip_count FROM track_scrobbles')[0].values[0][0], 1);
});

test('A delayed old async snapshot cannot overwrite the latest synchronous quit checkpoint', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soso-db-generation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseManager(':memory:');
  await db.init();
  t.after(() => db.db?.close());
  db.recordPlaybackSession({ sessionId: 'one', track, playedSeconds: 5 });
  db.dbFilePath = path.join(dir, 'state.sqlite');
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const write = fs.promises.writeFile;
  t.mock.method(fs.promises, 'writeFile', async (...args) => {
    await write(...args);
    await held;
  });
  const saving = db.saveAsync();
  db.recordPlaybackSession({ sessionId: 'one', track, playedSeconds: 25, completed: true });
  db.saveSync();
  const latest = fs.readFileSync(db.dbFilePath);
  release();
  await saving;
  assert.deepEqual(fs.readFileSync(db.dbFilePath), latest);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['state.sqlite', 'state.sqlite.bak']);
});

test('Failed async snapshots remove their temporary file and leave the prior database intact', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soso-db-save-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseManager(':memory:');
  await db.init();
  t.after(() => db.db?.close());
  db.recordPlaybackSession({ sessionId: 'one', track, playedSeconds: 5 });
  db.dbFilePath = path.join(dir, 'state.sqlite');
  db.saveSync();
  const previous = fs.readFileSync(db.dbFilePath),
    write = fs.promises.writeFile;
  t.mock.method(console, 'error', () => {});
  t.mock.method(fs.promises, 'writeFile', async (...args) => {
    await write(...args);
    throw new Error('simulated disk failure');
  });
  await assert.rejects(db.saveAsync(), /Не удалось сохранить/);
  assert.equal(db.getPersistenceStatus().state, 'error');
  assert.deepEqual(fs.readFileSync(db.dbFilePath), previous);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['state.sqlite', 'state.sqlite.bak']);
});

for (const failLatest of [false, true]) {
  test(`An overlapping save waits for its own revision and ${failLatest ? 'rejects on failure' : 'persists it'}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soso-db-overlapping-save-'));
    const db = new DatabaseManager(path.join(dir, 'library.sqlite'));
    await db.init();
    t.after(() => {
      db.db?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const oldWrite = Promise.withResolvers();
    const newWrite = Promise.withResolvers();
    const write = fs.promises.writeFile;
    let writes = 0;
    t.mock.method(console, 'error', () => {});
    t.mock.method(fs.promises, 'writeFile', async (...args) => {
      const current = ++writes;
      await (current === 1 ? oldWrite.promise : newWrite.promise);
      if (current === 2 && failLatest) throw new Error('second revision failed');
      return write(...args);
    });
    db.db.run('CREATE TABLE overlapping_saves (entry INTEGER)');
    db.db.run('INSERT INTO overlapping_saves VALUES (1)');
    const first = db.saveAsync();
    db.db.run('INSERT INTO overlapping_saves VALUES (2)');
    let settled = false;
    const second = db.saveAsync().finally(() => {
      settled = true;
    });
    const result = failLatest ? assert.rejects(second, /Не удалось сохранить/) : second;
    oldWrite.resolve();
    try {
      await first;
      await new Promise(setImmediate);
      assert.equal(writes, 2);
      assert.equal(settled, false);
    } finally {
      newWrite.resolve();
      await result;
    }
    if (failLatest) {
      assert.equal(db.getPersistenceStatus().state, 'error');
    } else {
      const snapshot = new db.db.constructor(fs.readFileSync(db.dbFilePath));
      try {
        assert.deepEqual(
          snapshot.exec('SELECT entry FROM overlapping_saves ORDER BY entry')[0].values,
          [[1], [2]],
        );
      } finally {
        snapshot.close();
      }
    }
  });
}
