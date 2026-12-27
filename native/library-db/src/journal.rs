use super::{
    reads::{policy, provider_ref, recording_key},
    sql_error, Library,
};
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::io;

pub(super) fn history(op: &str, request: &Value, previous: Value) -> io::Result<Value> {
    policy(json!({
        "op": "history",
        "request": {"op": op, "id": request["id"], "data": request["data"], "previous": previous}
    }))
}

impl Library {
    pub(super) fn playback_checkpoint(&self, request: &Value) -> io::Result<bool> {
        let lookup = history("session_lookup", request, Value::Null)?;
        if lookup.is_null() {
            return Ok(false);
        }
        let transaction = self.write_transaction()?;
        let previous = self.rows(&lookup)?.pop().unwrap_or(Value::Null);
        let plan = history("session_checkpoint", request, previous)?;
        if plan.is_null() {
            return Ok(false);
        }
        self.apply_plan(&plan)?;
        transaction.commit().map_err(sql_error)?;
        Ok(true)
    }

    pub(super) fn record_listening_history(&self, request: &Value) -> io::Result<bool> {
        let data = &request["data"];
        let Some(id) = request["id"].as_str().filter(|id| !id.is_empty()) else {
            return Ok(false);
        };
        let Some(title) = data["title"].as_str().filter(|title| !title.is_empty()) else {
            return Ok(false);
        };
        let artist = data["artist"].as_str().unwrap_or_default();
        let duration = data["duration"].as_f64().unwrap_or_default();
        let plan = history("history_append", request, Value::Null)?;
        let transaction = self.write_transaction()?;
        self.register_recording(
            id,
            &json!({"source":data["source"]}),
            title,
            artist,
            duration,
        )?;
        self.apply_plan(&plan)?;
        transaction.commit().map_err(sql_error)?;
        Ok(true)
    }

    pub(super) fn write_transaction(&self) -> io::Result<Transaction<'_>> {
        Transaction::new_unchecked(&self.connection, TransactionBehavior::Immediate)
            .map_err(sql_error)
    }

    pub(super) fn register_recording(
        &self,
        id: &str,
        metadata: &Value,
        title: &str,
        artist: &str,
        duration: f64,
    ) -> io::Result<String> {
        let (provider, provider_id) = provider_ref(metadata, id);
        let existing: Option<String> = self
            .connection
            .query_row(
                "SELECT recording_id FROM provider_tracks WHERE provider=? AND provider_id=?",
                params![provider, provider_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?;
        if let Some(existing) = existing.filter(|recording| !recording.is_empty()) {
            return Ok(existing);
        }
        let recording = recording_key(provider, provider_id);
        self.connection
            .execute(
                "INSERT OR IGNORE INTO recordings (id,title,artist,duration) VALUES (?,?,?,?)",
                params![recording, title, artist, duration],
            )
            .map_err(sql_error)?;
        self.connection
            .execute(
                "INSERT OR IGNORE INTO provider_tracks (provider,provider_id,legacy_id,recording_id) VALUES (?,?,?,?)",
                params![provider, provider_id, id, recording],
            )
            .map_err(sql_error)?;
        Ok(recording)
    }

    pub fn link_recordings(&self, original: &Value, replacement: &Value) -> io::Result<bool> {
        let transaction = self.write_transaction()?;
        if !self.link_recordings_in_transaction(original, replacement)? {
            return Ok(false);
        }
        transaction.commit().map_err(sql_error)?;
        Ok(true)
    }

    pub(super) fn link_recordings_in_transaction(
        &self,
        original: &Value,
        replacement: &Value,
    ) -> io::Result<bool> {
        if soso_compute_core::recording_metadata_match(original, replacement) & 2 == 0 {
            return Ok(false);
        }
        let register = |track: &Value| {
            let id = super::reads::value_id(&track["id"]);
            if id.is_empty() || id.encode_utf16().count() > 256 {
                return Err(io::Error::other("Invalid recording ID"));
            }
            let artist = track["artist"]
                .as_str()
                .or_else(|| track["artist"]["name"].as_str())
                .unwrap_or_default();
            self.register_recording(
                &id,
                track,
                track["title"].as_str().unwrap_or_default(),
                artist,
                track["duration"].as_f64().unwrap_or_default(),
            )
        };
        let keep = register(original)?;
        let other = register(replacement)?;
        if keep != other {
            self.run(
                "UPDATE provider_tracks SET recording_id=? WHERE recording_id=?",
                &json!([keep, other]),
            )?;
            self.run("DELETE FROM recordings WHERE id=?", &json!([other]))?;
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checkpoint(seconds: u32, completed: bool) -> Value {
        json!({
            "id":"session", "data":{
                "track_id":"yt_track", "track":{"title":"Track", "artist":{"name":"Artist"}},
                "seconds":seconds, "completed":completed, "origin":{"kind":"playlist", "id":"p"}
            }
        })
    }

    #[test]
    fn playback_checkpoint_commits_only_the_delta_across_concurrent_writers() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("library.sqlite");
        let library = Library::open(Some(&path)).unwrap();
        let concurrent = Library::open(Some(&path)).unwrap();
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let fence = &barrier;
            scope.spawn(move || {
                fence.wait();
                concurrent
                    .playback_checkpoint(&checkpoint(105, true))
                    .unwrap();
            });
            barrier.wait();
            library.playback_checkpoint(&checkpoint(80, false)).unwrap();
        });
        assert!(!library.playback_checkpoint(&checkpoint(105, true)).unwrap());
        let mut other_track = checkpoint(200, true);
        other_track["data"]["track_id"] = json!("yt_different");
        assert!(!library.playback_checkpoint(&other_track).unwrap());
        let rows = library.exec(
            "SELECT play_count, complete_count, (SELECT SUM(played_seconds) FROM listening_daily_time),
             (SELECT kind FROM taste_playback_origins WHERE session_id='session') FROM track_scrobbles",
            &Value::Null,
            true,
        ).unwrap();
        assert_eq!(rows[0]["values"], json!([[1, 1, 105.0, "playlist"]]));
    }

    #[test]
    fn listening_history_and_its_recording_are_committed_together() {
        let library = Library::open(None).unwrap();
        library
            .run(
                "CREATE TRIGGER reject_history BEFORE INSERT ON listening_history
             BEGIN SELECT RAISE(ABORT, 'history rejected'); END",
                &Value::Null,
            )
            .unwrap();
        let request = json!({"id":"yt_track", "data":{"source":"soundcloud", "title":"Track", "artist":"Artist"}});
        assert!(library.record_listening_history(&request).is_err());
        assert_eq!(
            library
                .exec("SELECT id FROM recordings", &Value::Null, true)
                .unwrap(),
            json!([])
        );
        library
            .run("DROP TRIGGER reject_history", &Value::Null)
            .unwrap();
        assert!(library.record_listening_history(&request).unwrap());
        assert_eq!(
            library.listening_history(None, &Value::Null).unwrap()[0]["track_id"],
            "yt_track"
        );
        assert_eq!(
            library
                .exec(
                    "SELECT recording_id FROM provider_tracks",
                    &Value::Null,
                    true
                )
                .unwrap()[0]["values"],
            json!([["rec:youtube:track"]])
        );
    }
}
