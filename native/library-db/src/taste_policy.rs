use super::{
    reads::{provider_ref, recording_key, value_id},
    sql_error, Library, LibraryMutation,
};
use rusqlite::OptionalExtension;
use serde_json::{json, Value};
use std::{collections::BTreeSet, io};

pub(super) fn context_id(value: &Value) -> String {
    let id = value_id(value);
    let id = id.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    if id.encode_utf16().count() > 256 || id.bytes().any(|byte| byte < 32) {
        return String::new();
    }
    id.to_owned()
}

impl Library {
    pub fn taste_policy(&self) -> io::Result<Value> {
        let snapshot = self.connection.unchecked_transaction().map_err(sql_error)?;
        let policy = self.read_taste_policy()?;
        snapshot.commit().map_err(sql_error)?;
        Ok(policy)
    }

    pub(super) fn read_taste_policy(&self) -> io::Result<Value> {
        let revision: i64 = self
            .connection
            .query_row(
                "SELECT revision FROM taste_policy_revision WHERE id=1",
                [],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        let rows = self.rows(
            &json!({"sql":"SELECT scope,id,label FROM taste_exclusions ORDER BY scope,id"}),
        )?;
        let mut recordings = BTreeSet::new();
        let mut tracks = Vec::new();
        let mut lookup = self
            .connection
            .prepare(
                "SELECT p.recording_id,r.title,r.artist,r.duration FROM provider_tracks p
                 JOIN recordings r ON r.id=p.recording_id WHERE p.provider=? AND p.provider_id=?",
            )
            .map_err(sql_error)?;
        for row in rows.iter().filter(|row| row["scope"] == "track") {
            let id = value_id(&row["id"]);
            let (provider, id) = provider_ref(&Value::Null, &id);
            let recording: Option<(String, String, String, f64)> = lookup
                .query_row([provider, id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .optional()
                .map_err(sql_error)?;
            if let Some((id, title, artist, duration)) = recording.filter(|r| !r.0.is_empty()) {
                if recordings.insert(id) && duration > 0.0 {
                    tracks.push(json!({"title":title,"artist":artist,"duration":duration}));
                }
            } else {
                recordings.insert(recording_key(provider, id));
            }
        }
        let mut result = json!({"revision":revision,"exclusions":rows});
        if !recordings.is_empty() {
            result["excludedRecordings"] = json!(recordings);
        }
        if !tracks.is_empty() {
            result["excludedTracks"] = json!(tracks);
        }
        Ok(result)
    }

    pub fn set_taste_excluded(&self, request: &Value) -> io::Result<LibraryMutation> {
        let scope = request["scope"]
            .as_str()
            .filter(|scope| matches!(*scope, "track" | "playlist"));
        let excluded = request["excluded"].as_bool();
        let (Some(scope), Some(excluded)) = (scope, excluded) else {
            return Err(io::Error::other("Invalid taste exclusion"));
        };
        let id = context_id(&request["id"]);
        let id = if scope == "track" {
            id.strip_prefix("dz_").unwrap_or(&id)
        } else {
            &id
        };
        if id.is_empty() || request.get("label").is_some_and(|label| !label.is_string()) {
            return Err(io::Error::other("Invalid taste identity"));
        }
        let transaction = self.write_transaction()?;
        let exists = self
            .connection
            .query_row(
                "SELECT 1 FROM taste_exclusions WHERE scope=? AND id=?",
                [scope, id],
                |_| Ok(()),
            )
            .optional()
            .map_err(sql_error)?
            .is_some();
        if exists == excluded {
            return Ok(LibraryMutation::new(
                self.read_taste_policy()?,
                false,
                false,
            ));
        }
        if excluded {
            let count: i64 = self
                .connection
                .query_row("SELECT count(*) FROM taste_exclusions", [], |row| {
                    row.get(0)
                })
                .map_err(sql_error)?;
            if count >= 10_000 {
                return Err(io::Error::other("Too many taste exclusions"));
            }
            if scope == "track" {
                let metadata = &request["recording"];
                let text = |field: &str| {
                    metadata[field].as_str().filter(|value| {
                        !value.trim().is_empty() && value.encode_utf16().count() <= 500
                    })
                };
                let duration = metadata["duration"].as_f64().filter(|&value| value > 0.0);
                if let (Some(title), Some(artist), Some(duration)) =
                    (text("title"), text("artist"), duration)
                {
                    let recording =
                        self.register_recording(id, &Value::Null, title, artist, duration)?;
                    self.run(
                        "UPDATE recordings SET title=?,artist=?,duration=? WHERE id=?
                         AND (title='' OR artist='' OR duration<=0)",
                        &json!([title, artist, duration, recording]),
                    )?;
                }
            }
            let raw = request["label"].as_str().unwrap_or_default();
            let label: String = raw
                .chars()
                .scan(500usize, |budget, c| {
                    *budget = budget.checked_sub(c.len_utf16())?;
                    Some(c)
                })
                .collect();
            self.run(
                "INSERT INTO taste_exclusions(scope,id,label) VALUES(?,?,?)",
                &json!([scope, id, label]),
            )?;
        } else {
            self.run(
                "DELETE FROM taste_exclusions WHERE scope=? AND id=?",
                &json!([scope, id]),
            )?;
        }
        self.run(
            "UPDATE taste_policy_revision SET revision=revision+1 WHERE id=1",
            &Value::Null,
        )?;
        let policy = self.read_taste_policy()?;
        transaction.commit().map_err(sql_error)?;
        Ok(LibraryMutation::new(policy, true, true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn track_exclusion_reads_recording_metadata_after_reopening() {
        let directory = tempfile::tempdir().unwrap();
        let filename = directory.path().join("library.sqlite");
        let original = Library::open(Some(&filename)).unwrap();
        let metadata = json!({"title":"Custer","artist":"Slipknot","duration":180.5});
        let mutation = original
            .set_taste_excluded(&json!({
                "scope":"track","id":"yt_testtrack01","label":"Custer","excluded":true,
                "recording":metadata
            }))
            .unwrap();
        assert_eq!(mutation.value["excludedTracks"], json!([metadata]));
        drop(original);

        let reopened = Library::open(Some(&filename)).unwrap();
        assert_eq!(reopened.taste_policy().unwrap(), mutation.value);
        reopened
            .run(
                "INSERT INTO liked_tracks (deezer_id,title,artist) VALUES ('yt_other','Other','Artist')",
                &Value::Null,
            )
            .unwrap();
        let backup = reopened.export_backup().unwrap();
        let imported = Library::open(None).unwrap();
        assert_eq!(
            imported.import_backup(&backup["payload"]).value["success"],
            true
        );
        assert_eq!(
            imported.taste_policy().unwrap()["excludedTracks"],
            json!([metadata])
        );
        let restored = reopened
            .set_taste_excluded(&json!({"scope":"track","id":"yt_testtrack01","excluded":false}))
            .unwrap();
        assert!(restored.value.get("excludedTracks").is_none());
    }
}
