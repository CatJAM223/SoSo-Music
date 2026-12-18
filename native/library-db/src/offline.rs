use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};
use std::{io, path::Path, time::Duration};

pub struct OfflineIndex(Connection);

pub struct OfflineEntry {
    pub audio: String,
    pub cover: Option<String>,
    pub metadata: Value,
}

type Files = (String, Option<String>);

impl OfflineIndex {
    pub fn open(path: &Path) -> io::Result<Self> {
        let database = Connection::open(path).map_err(error)?;
        database
            .busy_timeout(Duration::from_secs(3))
            .map_err(error)?;
        database.execute_batch(
            "PRAGMA synchronous=FULL;
             CREATE TABLE IF NOT EXISTS offline_tracks (
                 track_key TEXT PRIMARY KEY, audio TEXT NOT NULL, cover TEXT,
                 size_bytes INTEGER NOT NULL, metadata TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS offline_audio ON offline_tracks(audio);
             CREATE INDEX IF NOT EXISTS offline_cover ON offline_tracks(cover);
             CREATE TABLE IF NOT EXISTS offline_removals (
                 kind TEXT NOT NULL, file TEXT NOT NULL, PRIMARY KEY(kind,file)
             );
             CREATE TABLE IF NOT EXISTS offline_settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL);",
        ).map_err(error)?;
        Ok(Self(database))
    }

    pub fn migrated(&self) -> io::Result<bool> {
        Ok(self
            .0
            .query_row(
                "SELECT value FROM offline_settings WHERE key='indexeddb_migrated'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(error)?
            == Some(1))
    }

    /// A crash must never leave the migration marked complete without the old journal.
    pub fn finish_migration<'a>(
        &mut self,
        pending: impl IntoIterator<Item = &'a str>,
    ) -> io::Result<()> {
        let update = self.0.transaction().map_err(error)?;
        for id in pending {
            queue_removed(&update, &(id.to_owned(), None))?;
        }
        update.execute("INSERT OR REPLACE INTO offline_settings (key,value) VALUES ('indexeddb_migrated',1)", []).map_err(error)?;
        update.commit().map_err(error)
    }

    pub fn entry(&self, key: &str) -> io::Result<Option<OfflineEntry>> {
        let row: Option<(String, Option<String>, String)> = self
            .0
            .query_row(
                "SELECT audio,cover,metadata FROM offline_tracks WHERE track_key=?",
                [key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(error)?;
        row.map(|(audio, cover, metadata)| {
            Ok(OfflineEntry {
                audio,
                cover,
                metadata: serde_json::from_str(&metadata)?,
            })
        })
        .transpose()
    }

    /// Startup membership needs only the primary-key index, including on old databases.
    pub fn keys(&self) -> io::Result<Vec<String>> {
        let mut query = self
            .0
            .prepare("SELECT track_key FROM offline_tracks ORDER BY track_key")
            .map_err(error)?;
        let rows = query.query_map([], |row| row.get(0)).map_err(error)?;
        rows.collect::<Result<_, _>>().map_err(error)
    }

    pub fn entries(&self) -> io::Result<Vec<Value>> {
        let mut query = self
            .0
            .prepare("SELECT metadata FROM offline_tracks ORDER BY track_key")
            .map_err(error)?;
        let rows = query
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(error)?;
        rows.map(|row| Ok(serde_json::from_str(&row.map_err(error)?)?))
            .collect()
    }

    pub fn stats(&self) -> io::Result<Value> {
        let (count, bytes, pending): (i64, i64, i64) = self.0.query_row(
            "SELECT COUNT(*), COALESCE(SUM(size_bytes),0), (SELECT COUNT(*) FROM offline_removals) FROM offline_tracks", [],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
        ).map_err(error)?;
        Ok(
            json!({"count":count,"totalBytes":bytes,"formattedSize":format!("{:.1} MB", bytes as f64 / 1048576.0),"pendingRemovals":pending}),
        )
    }

    pub fn store(&mut self, key: &str, entry: &OfflineEntry, size: i64) -> io::Result<()> {
        let update = self.0.transaction().map_err(error)?;
        let previous = update
            .query_row(
                "SELECT audio,cover FROM offline_tracks WHERE track_key=?",
                [key],
                file_pair,
            )
            .optional()
            .map_err(error)?;
        update.execute(
            "INSERT INTO offline_tracks(track_key,audio,cover,size_bytes,metadata) VALUES(?,?,?,?,?)
             ON CONFLICT(track_key) DO UPDATE SET audio=excluded.audio, cover=excluded.cover,
                size_bytes=excluded.size_bytes, metadata=excluded.metadata",
            params![key, entry.audio, entry.cover, size, serde_json::to_string(&entry.metadata)?],
        ).map_err(error)?;
        // A legacy ID can be shared by more than one historical row.
        update.execute(
            "DELETE FROM offline_removals WHERE (kind='audio' AND file=?) OR (kind='cover' AND file=?)",
            params![entry.audio, entry.cover],
        ).map_err(error)?;
        if let Some(previous) = previous {
            queue_removed(&update, &previous)?;
        }
        update.commit().map_err(error)
    }

    pub fn remove(&mut self, key: Option<&str>) -> io::Result<()> {
        let update = self.0.transaction().map_err(error)?;
        match key {
            Some(key) => {
                let previous = update.query_row("SELECT audio,cover FROM offline_tracks WHERE track_key=?", [key], file_pair).optional().map_err(error)?;
                update.execute("DELETE FROM offline_tracks WHERE track_key=?", [key]).map_err(error)?;
                if let Some(previous) = previous {
                    queue_removed(&update, &previous)?;
                }
            }
            None => update.execute_batch(
                "INSERT OR IGNORE INTO offline_removals SELECT 'audio',audio FROM offline_tracks;
                 INSERT OR IGNORE INTO offline_removals SELECT 'cover',cover FROM offline_tracks WHERE cover IS NOT NULL;
                 DELETE FROM offline_tracks;",
            ).map_err(error)?,
        }
        update.commit().map_err(error)
    }

    pub fn pending(&self) -> io::Result<Vec<(String, String)>> {
        let mut query = self
            .0
            .prepare("SELECT kind,file FROM offline_removals")
            .map_err(error)?;
        let rows = query
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(error)?;
        rows.collect::<Result<_, _>>().map_err(error)
    }

    pub fn schedule_removal(&self, kind: &str, file: &str) -> io::Result<()> {
        self.0
            .execute(
                "INSERT OR IGNORE INTO offline_removals (kind,file) VALUES (?,?)",
                [kind, file],
            )
            .map_err(error)?;
        Ok(())
    }

    pub fn removal_done(&self, kind: &str, file: &str) -> io::Result<()> {
        self.0
            .execute(
                "DELETE FROM offline_removals WHERE kind=? AND file=?",
                [kind, file],
            )
            .map_err(error)?;
        Ok(())
    }
}

fn queue_removed(transaction: &Transaction<'_>, previous: &Files) -> io::Result<()> {
    transaction.execute(
        "INSERT OR IGNORE INTO offline_removals SELECT 'audio',?1 WHERE NOT EXISTS(SELECT 1 FROM offline_tracks WHERE audio=?1)",
        [&previous.0],
    ).map_err(error)?;
    if let Some(cover) = &previous.1 {
        transaction.execute(
            "INSERT OR IGNORE INTO offline_removals SELECT 'cover',?1 WHERE NOT EXISTS(SELECT 1 FROM offline_tracks WHERE cover=?1)",
            [cover],
        ).map_err(error)?;
    }
    Ok(())
}

fn file_pair(row: &rusqlite::Row<'_>) -> rusqlite::Result<Files> {
    Ok((row.get(0)?, row.get(1)?))
}

fn error(error: rusqlite::Error) -> io::Error {
    io::Error::other(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_persists_removals_and_rolls_back_on_error() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("offline.sqlite");
        let mut db = OfflineIndex::open(&path)?;
        db.0.execute_batch("CREATE TEMP TRIGGER fail_mark BEFORE INSERT ON offline_settings BEGIN SELECT RAISE(ABORT, 'fixture'); END;").map_err(error)?;
        assert!(db.finish_migration(["old.mp3"]).is_err());
        assert!(!db.migrated()?);
        assert!(db.pending()?.is_empty());
        db.0.execute_batch("DROP TRIGGER fail_mark")
            .map_err(error)?;
        db.finish_migration(["old.mp3", "old.mp3"])?;
        drop(db);
        let db = OfflineIndex::open(&path)?;
        assert!(db.migrated()?);
        assert_eq!(
            db.pending()?,
            vec![(String::from("audio"), String::from("old.mp3"))]
        );
        Ok(())
    }

    #[test]
    #[ignore = "manual benchmark for offline library startup"]
    fn compare_membership_reads() -> io::Result<()> {
        let db = OfflineIndex::open(Path::new(":memory:"))?;
        db.0.execute_batch(
            "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
             INSERT INTO offline_tracks SELECT 'sc_'||i, i||'.mp3',NULL,123456,
             json_object('trackId','sc_'||i,'artist','Artist '||i,'title','Music '||i,
             'album','Album','duration',200,'source','soundcloud','sizeBytes',123456,
             'coverUrl','https://example.test/cover/'||i,'cachedAt','2026-01-01')
             FROM n;",
        )
        .map_err(error)?;
        let mut samples = [Vec::new(), Vec::new()];
        for i in 0..18 {
            let start = std::time::Instant::now();
            let wire = if i % 2 == 0 {
                serde_json::to_vec(&db.entries()?)?
            } else {
                serde_json::to_vec(&db.keys()?)?
            };
            samples[i % 2].push((start.elapsed(), wire.len()));
        }
        for (name, mut results) in ["metadata", "keys"].into_iter().zip(samples) {
            results.sort();
            println!("{name}: {:?}, {} bytes", results[4].0, results[4].1);
        }
        Ok(())
    }

    #[test]
    fn membership_survives_reopen_without_decoding_metadata() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("offline.sqlite");
        let mut db = OfflineIndex::open(&path)?;
        for key in ["yt_1", "sc_1"] {
            db.store(
                key,
                &OfflineEntry {
                    audio: format!("{key}.mp3"),
                    cover: None,
                    metadata: json!({"trackId": key}),
                },
                10,
            )?;
        }
        drop(db);
        let db = OfflineIndex::open(&path)?;
        assert_eq!(db.keys()?, ["sc_1", "yt_1"]);
        assert_eq!(db.entries()?[0]["trackId"], "sc_1");
        db.0.execute("UPDATE offline_tracks SET metadata='broken'", [])
            .map_err(error)?;
        assert_eq!(db.keys()?, ["sc_1", "yt_1"]);
        Ok(())
    }
}
