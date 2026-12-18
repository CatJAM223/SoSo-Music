import test from 'node:test';
import assert from 'node:assert/strict';
import { openFixture as fixture } from './fixtures/library/nativeLibrary.ts';
function track(db, id, title = 'ТЕСТ', artist = 'Артист', album = 'Альбом') {
  db.run(
    'INSERT INTO liked_tracks(deezer_id,title,artist,album,duration,liked_at) VALUES(?,?,?,?,?,?)',
    [id, title, artist, album, 60, '2026-01-01'],
  );
}
test('Compact library queue preserves the ordered metadata of the object query', () => {
  const db = fixture();
  try {
    track(db, 'a', 'Зета');
    track(db, 'yt_b', 'Альфа');
    track(db, 'sc_c', 'Альфа');
    db.run(
      "UPDATE liked_tracks SET liked_at='2026-02-01', album_id='album', cover_url='https://fixture.invalid/cover.jpg' WHERE deezer_id='yt_b'",
    );
    for (const input of [{}, { sort: 'oldest' }, { query: 'альфа', sort: 'title' }]) {
      const compact = db.query('db:getLibraryPlaybackRows', input);
      const original = db.query('db:getLibraryPage', { kind: 'tracks', ...input }).items;
      assert.deepEqual(
        compact,
        original.map((row) => [
          row.deezer_id,
          row.title,
          row.artist,
          row.album,
          row.album_id,
          row.cover_url,
          row.preview_url,
          row.duration,
        ]),
      );
    }
  } finally {
    db.close();
  }
});
test('SQL paging: Cyrillic case-fold, literal wildcards, separate search fields', () => {
  const db = fixture();
  try {
    track(db, 'a', 'ПРИВЕТ 100%_');
    track(db, 'b', 'Other', 'СЛОВО');
    track(db, 'c', 'Other', 'Other', 'АЛЬБОМ');
    track(db, 'd', 'Boundary', 'abc', 'def');
    for (const [query, ids] of [
      ['привет', ['a']],
      ['100%_', ['a']],
      ['слово', ['b']],
      ['альбом', ['a', 'b', 'c']],
      ['%', ['a']],
      ['_', ['a']],
      ["' OR 1=1 --", []],
      ['cde', []],
    ])
      assert.deepEqual(
        db.query('db:getLibraryPage', { kind: 'tracks', query }).items.map((x) => x.deezer_id),
        ids,
      );
  } finally {
    db.close();
  }
});
test('SQL paging: deterministic tied dates and offset continuity, all sorts', () => {
  const db = fixture();
  try {
    for (const [id, title] of [
      ['c', 'Бета'],
      ['a', 'Яблоко'],
      ['b', 'Альфа'],
    ])
      track(db, id, title);
    for (const sort of ['recent', 'oldest', 'title']) {
      const ids = [];
      let offset = 0;
      do {
        const page = db.query('db:getLibraryPage', { kind: 'tracks', sort, offset, limit: 1 });
        assert.equal(page.total, 3);
        ids.push(...page.items.map((x) => x.deezer_id));
        offset = page.nextOffset;
      } while (offset !== null);
      assert.deepEqual(ids, sort === 'title' ? ['b', 'c', 'a'] : ['a', 'b', 'c']);
      assert.equal(new Set(ids).size, 3);
    }
    assert.deepEqual(db.query('db:getLibraryPage', { kind: 'tracks', offset: 999 }).items, []);
  } finally {
    db.close();
  }
});
test('SQL paging: playlist canonical text, count is per page item, synthetic card excluded', () => {
  const db = fixture();
  try {
    db.run('INSERT INTO playlists(id,name,description) VALUES(?,?,?)', [
      'p1',
      'Rock &amp; Roll',
      'ТЕСТ',
    ]);
    db.run('INSERT INTO playlists(id,name,description) VALUES(?,?,?)', ['p2', 'Other', '']);
    db.run(
      'INSERT INTO playlist_tracks(playlist_id,track_deezer_id,title,artist,position) VALUES(?,?,?,?,?)',
      ['p1', 't', 'T', 'A', 0],
    );
    const page = db.query('db:getLibraryPage', { kind: 'playlists', query: '& roll', limit: 1 });
    assert.equal(page.total, 1);
    assert.equal(page.items[0].name, 'Rock & Roll');
    assert.equal(page.items[0].track_count, 1);
    assert.equal(db.query('db:getLibraryPage', { kind: 'playlists', query: 'тест' }).total, 1);
    assert.equal(db.query('db:getLibraryStats').playlists, 2);
  } finally {
    db.close();
  }
});
test('SQL paging: compact membership preserves artist aliases; hero stats ignore query', () => {
  const db = fixture();
  try {
    track(db, 'a');
    db.run('INSERT INTO saved_albums(album_id,title,artist_name) VALUES(?,?,?)', [
      'sc_album',
      'Album',
      'Artist',
    ]);
    db.run('INSERT INTO followed_artists(id,name) VALUES(?,?)', ['sc_artist', 'ИМЯ']);
    assert.deepEqual(db.query('db:getSavedAlbumIds'), ['sc_album']);
    assert.deepEqual(db.query('db:getArtistMembership'), [{ id: 'sc_artist', name: 'ИМЯ' }]);
    const stats = db.query('db:getLibraryStats');
    assert.deepEqual(stats, {
      tracks: 1,
      playlists: 0,
      albums: 1,
      artists: 1,
      durationSeconds: 60,
    });
    assert.equal(db.query('db:getLibraryPage', { kind: 'tracks', query: 'missing' }).total, 0);
    assert.equal(db.query('db:getLibraryStats').tracks, 1);
  } finally {
    db.close();
  }
});
test('SQL paging: explicit playback reads complete matching order beyond page 0', () => {
  const db = fixture();
  try {
    for (let i = 0; i < 205; i++) track(db, String(i).padStart(3, '0'), i % 2 ? 'Skip' : 'MATCH');
    assert.equal(
      db.query('db:getLibraryPage', { kind: 'tracks', query: 'match', limit: 20 }).items.length,
      20,
    );
    const all = db.query('db:getLibraryPlaybackRows', { query: 'match', sort: 'oldest' });
    assert.equal(all.length, 103);
    assert.equal(all.at(-1)[0], '204');
  } finally {
    db.close();
  }
});
test('SQL paging: new database handles receive Unicode functions; malformed IPC rejected', () => {
  for (let n = 0; n < 2; n++) {
    const db = fixture();
    try {
      track(db, 't');
      assert.equal(db.query('db:getLibraryPage', { kind: 'tracks', query: 'тест' }).total, 1);
    } finally {
      db.close();
    }
  }
  const db = fixture();
  try {
    for (const request of [
      null,
      [],
      { kind: '__proto__' },
      { kind: 'tracks', sort: 'DROP TABLE liked_tracks' },
      { kind: 'tracks', query: 42 },
      { kind: 'tracks', query: 'x'.repeat(513) },
      { kind: 'tracks', limit: 0 },
      { kind: 'tracks', limit: 201 },
      { kind: 'tracks', offset: -1 },
      { kind: 'tracks', offset: Infinity },
    ])
      assert.throws(() => db.query('db:getLibraryPage', request));
  } finally {
    db.close();
  }
  assert.throws(() => db.query('db:getLibraryStats'), /closed/);
});
