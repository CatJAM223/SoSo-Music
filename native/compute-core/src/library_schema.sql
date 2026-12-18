CREATE TABLE IF NOT EXISTS library_genre_tags (cache_key TEXT PRIMARY KEY, genres TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS library_taste_preferences (id INTEGER PRIMARY KEY CHECK (id = 1), auto_analyze INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS liked_tracks (
  deezer_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album TEXT,
  album_id TEXT,
  cover_url TEXT,
  preview_url TEXT,
  duration INTEGER,
  liked_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS saved_albums (
  album_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  artist_name TEXT NOT NULL,
  artist_id TEXT,
  cover_url TEXT,
  release_date TEXT,
  record_type TEXT,
  track_count INTEGER,
  saved_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS followed_artists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  picture_url TEXT,
  followed_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  cover_url TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id TEXT NOT NULL,
  track_deezer_id TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album TEXT,
  cover_url TEXT,
  preview_url TEXT,
  duration INTEGER,
  position INTEGER NOT NULL,
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (playlist_id, track_deezer_id)
);
CREATE TABLE IF NOT EXISTS search_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query TEXT NOT NULL UNIQUE,
  searched_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS track_scrobbles (
  track_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  play_count INTEGER DEFAULT 1,
  complete_count INTEGER DEFAULT 0,
  skip_count INTEGER DEFAULT 0,
  repeat_count INTEGER DEFAULT 0,
  last_played_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS playback_sessions (
  session_id TEXT PRIMARY KEY,
  track_id TEXT NOT NULL,
  played_seconds REAL NOT NULL DEFAULT 0,
  counted INTEGER NOT NULL DEFAULT 1,
  taste_neutral INTEGER NOT NULL DEFAULT 0,
  completed INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  repeated INTEGER NOT NULL DEFAULT 0,
  started_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS listening_daily_time (
  day TEXT PRIMARY KEY,
  played_seconds REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS disliked_tracks (
  track_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  disliked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  details TEXT
);
CREATE TABLE IF NOT EXISTS listening_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album TEXT,
  cover_url TEXT,
  source TEXT,
  duration INTEGER,
  played_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS lyrics_cache (
  cache_key TEXT PRIMARY KEY,
  lyrics_json TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS taste_exclusions (scope TEXT NOT NULL CHECK(scope IN ('track','playlist')), id TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', PRIMARY KEY(scope,id));
CREATE TABLE IF NOT EXISTS taste_policy_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
INSERT OR IGNORE INTO taste_policy_revision(id,revision) VALUES(1,0);
CREATE INDEX IF NOT EXISTS idx_playback_sessions_track ON playback_sessions(track_id);
CREATE INDEX IF NOT EXISTS idx_playback_sessions_started ON playback_sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_history_artwork ON listening_history(track_id, played_at, id);
CREATE TABLE IF NOT EXISTS taste_playback_origins (session_id TEXT PRIMARY KEY, kind TEXT NOT NULL, context_id TEXT NOT NULL, FOREIGN KEY(session_id) REFERENCES playback_sessions(session_id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS recordings (id TEXT PRIMARY KEY, title TEXT NOT NULL, artist TEXT NOT NULL, duration REAL NOT NULL);
CREATE TABLE IF NOT EXISTS provider_tracks (provider TEXT NOT NULL, provider_id TEXT NOT NULL, legacy_id TEXT NOT NULL, recording_id TEXT NOT NULL REFERENCES recordings(id), PRIMARY KEY(provider, provider_id));
CREATE INDEX IF NOT EXISTS idx_provider_recording ON provider_tracks(recording_id);
CREATE INDEX IF NOT EXISTS idx_provider_legacy ON provider_tracks(legacy_id, recording_id);
