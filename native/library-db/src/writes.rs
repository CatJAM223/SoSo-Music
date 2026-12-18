use super::{
    journal::history,
    reads::{collection, value_id},
    sql_error, Library,
};
use crate::text::canonical_playlist;
use serde_json::{json, Value};
use std::{collections::BTreeSet, io};

pub struct LibraryMutation {
    pub value: Value,
    pub changed: bool,
    pub taste_changed: bool,
}

impl LibraryMutation {
    pub(super) fn new(value: Value, changed: bool, taste_changed: bool) -> Self {
        Self {
            value,
            changed,
            taste_changed,
        }
    }

    fn unchanged(value: Value) -> Self {
        Self::new(value, false, false)
    }

    fn saved(value: Value) -> Self {
        Self::new(value, true, false)
    }

    fn taste(value: Value) -> Self {
        Self::new(value, true, true)
    }
}

impl Library {
    pub fn write_provider_data(
        &self,
        command: &str,
        request: &Value,
    ) -> io::Result<LibraryMutation> {
        match command {
            "library:linkRecordings" => {
                let changed =
                    self.link_recordings(&request["original"], &request["replacement"])?;
                Ok(LibraryMutation::new(
                    json!({"changed":changed}),
                    changed,
                    false,
                ))
            }
            "library:storeLyrics" => {
                let Some(key) = request["key"].as_str().filter(|key| !key.is_empty()) else {
                    return Err(io::Error::other("Invalid lyrics cache key"));
                };
                let Some(lines) = request["lines"]
                    .as_array()
                    .filter(|lines| !lines.is_empty())
                else {
                    return Ok(LibraryMutation::unchanged(json!({})));
                };
                let transaction = self.write_transaction()?;
                self.run(
                    "INSERT OR REPLACE INTO lyrics_cache (cache_key, lyrics_json, synced, updated_at) VALUES (?, ?, ?, datetime('now'))",
                    &json!([key, serde_json::to_string(lines)?, request["synced"] == true]),
                )?;
                self.run("DELETE FROM lyrics_cache WHERE cache_key NOT IN (SELECT cache_key FROM lyrics_cache ORDER BY updated_at DESC LIMIT 300)", &Value::Null)?;
                transaction.commit().map_err(sql_error)?;
                Ok(LibraryMutation::saved(json!({})))
            }
            "library:storeGenres" => {
                let key = request["key"]
                    .as_str()
                    .filter(|key| !key.is_empty())
                    .ok_or_else(|| io::Error::other("Invalid genre cache key"))?;
                let genres = request["genres"]
                    .as_array()
                    .filter(|genres| genres.iter().all(Value::is_string))
                    .ok_or_else(|| io::Error::other("Invalid genre tags"))?;
                self.run(
                    "INSERT OR REPLACE INTO library_genre_tags (cache_key, genres, updated_at) VALUES (?, ?, CAST(unixepoch('now','subsec')*1000 AS INTEGER))",
                    &json!([key, serde_json::to_string(genres)?]),
                )?;
                Ok(LibraryMutation::saved(json!({})))
            }
            "library:setAutoAnalyze" => {
                let enabled = request["enabled"]
                    .as_bool()
                    .ok_or_else(|| io::Error::other("Invalid automatic analysis setting"))?;
                self.run("INSERT OR REPLACE INTO library_taste_preferences (id, auto_analyze) VALUES (1, ?)", &json!([enabled]))?;
                Ok(LibraryMutation::saved(json!({})))
            }
            _ => Err(io::Error::other("Unknown provider storage operation")),
        }
    }

    pub fn write_local(
        &self,
        command: &str,
        args: &[Value],
    ) -> io::Result<Option<LibraryMutation>> {
        let first = args.first().unwrap_or(&Value::Null);
        let second = args.get(1).unwrap_or(&Value::Null);
        let id = first.as_str().unwrap_or_default();
        if matches!(
            id,
            soso_compute_core::DISLIKED_PLAYLIST_ID
                | soso_compute_core::TASTE_EXCLUSIONS_PLAYLIST_ID
        ) {
            match command {
                "db:updatePlaylist" => return Ok(Some(LibraryMutation::unchanged(Value::Null))),
                "db:setPlaylistCover"
                | "db:deletePlaylist"
                | "db:addTrackToPlaylist"
                | "db:removeTrackFromPlaylist" => {
                    return Ok(Some(LibraryMutation::unchanged(json!(false))));
                }
                _ => {}
            }
        }
        let response = match command {
            "db:recordPlaybackSession" => {
                let track = &first["track"];
                let request = json!({"id":first["sessionId"], "data":{
                    "track_id":value_id(&track["id"]), "track":track,
                    "seconds":number(&first["playedSeconds"]),
                    "startedAtMs":first["startedAtMs"], "dailyProgress":first["dailyProgress"],
                    "completed":truthy(&first["completed"]), "skipped":truthy(&first["skipped"]),
                    "taste_neutral":first["tasteNeutral"] == true,
                    "repeated":truthy(&first["repeated"]), "origin":playback_origin(&first["origin"])
                }});
                LibraryMutation::new(Value::Null, self.playback_checkpoint(&request)?, false)
            }
            "db:addListeningHistory" => {
                let mut data = first.clone();
                if data.is_object() {
                    clean_urls(&mut data, &["cover_url"]);
                }
                let request = json!({"id":value_id(&first["track_id"]), "data":data});
                LibraryMutation::new(Value::Null, self.record_listening_history(&request)?, false)
            }
            "db:clearListeningHistory" => {
                self.apply(&history("history_clear", &Value::Null, Value::Null)?)?;
                LibraryMutation::saved(Value::Null)
            }
            "db:addSearchHistory" => self.add_search(first)?,
            "db:clearSearchHistory" => {
                self.apply(&collection("search_clear", &Value::Null)?)?;
                LibraryMutation::saved(Value::Null)
            }
            "db:deleteSearchHistoryItem" | "db:removeSearchHistoryItem" => {
                self.apply(&collection("search_remove", &json!({"id":first}))?)?;
                LibraryMutation::saved(Value::Null)
            }
            "db:toggleLikeTrack" => self.toggle_like(first)?,
            "db:toggleSaveAlbum" => self.toggle_album(first)?,
            "db:toggleFollowArtist" => self.toggle_artist(first)?,
            "db:dislikeTrack" => {
                let mut data = first.clone();
                if data.is_object() {
                    clean_urls(&mut data, &["cover_url"]);
                }
                let plan = history("dislike", &journal_track(&data, first), Value::Null)?;
                if plan.is_null() {
                    LibraryMutation::unchanged(json!(false))
                } else {
                    let transaction = self.write_transaction()?;
                    self.apply_plan(&plan)?;
                    transaction.commit().map_err(sql_error)?;
                    LibraryMutation::taste(json!(true))
                }
            }
            "db:undislikeTrack" => {
                if !truthy(first) || value_id(first).is_empty() {
                    return Ok(Some(LibraryMutation::unchanged(json!(false))));
                }
                self.apply(&history(
                    "undislike",
                    &json!({"id":value_id(first)}),
                    Value::Null,
                )?)?;
                LibraryMutation::taste(json!(true))
            }
            "db:createPlaylist" => self.create_playlist(id, second.as_str().unwrap_or_default())?,
            "db:updatePlaylist" => self.update_playlist(id, second)?,
            "db:setPlaylistCover" => {
                if id.is_empty() || !is_cover(second) {
                    return Ok(Some(LibraryMutation::unchanged(json!(false))));
                }
                self.apply(&collection(
                    "playlist_cover",
                    &json!({"id":id,"data":{"cover_url":second}}),
                )?)?;
                let changed = self.changes() > 0;
                LibraryMutation::new(json!(changed), changed, false)
            }
            "db:deletePlaylist" => {
                if id.is_empty() {
                    return Ok(Some(LibraryMutation::unchanged(json!(false))));
                }
                let transaction = self.write_transaction()?;
                self.apply_plan(&collection("delete_playlist", &json!({"id":id}))?)?;
                transaction.commit().map_err(sql_error)?;
                LibraryMutation::taste(json!(true))
            }
            "db:addTrackToPlaylist" => {
                if id.is_empty() || !second.is_object() {
                    return Ok(Some(LibraryMutation::unchanged(json!(false))));
                }
                let mut track = second.clone();
                clean_urls(&mut track, &["cover_url", "preview_url"]);
                track["track_id"] = json!(value_id(&second["deezer_id"]));
                track["duration"] = json!(number(&second["duration"]));
                self.apply(&collection(
                    "playlist_add_track",
                    &json!({"id":id,"data":track}),
                )?)?;
                LibraryMutation::taste(json!(true))
            }
            "db:removeTrackFromPlaylist" => {
                let track_id = value_id(second);
                if id.is_empty() || track_id.is_empty() {
                    return Ok(Some(LibraryMutation::unchanged(json!(false))));
                }
                self.apply(&collection(
                    "playlist_remove_track",
                    &json!({"id":id,"data":{"track_id":track_id}}),
                )?)?;
                LibraryMutation::taste(json!(true))
            }
            _ => return Ok(None),
        };
        Ok(Some(response))
    }

    fn add_search(&self, query: &Value) -> io::Result<LibraryMutation> {
        if !query.is_string() {
            return Ok(LibraryMutation::unchanged(Value::Null));
        }
        let plan = collection("search_add", &json!({"data":{"query":query}}))?;
        if plan.is_null() {
            return Ok(LibraryMutation::unchanged(Value::Null));
        }
        let transaction = self.write_transaction()?;
        self.apply(&plan)?;
        self.apply(&collection("search_prune", &Value::Null)?)?;
        transaction.commit().map_err(sql_error)?;
        Ok(LibraryMutation::saved(Value::Null))
    }

    fn toggle_like(&self, data: &Value) -> io::Result<LibraryMutation> {
        let id = value_id(&data["deezer_id"]);
        if id.is_empty() {
            return Ok(LibraryMutation::unchanged(json!({"liked":false})));
        }
        let transaction = self.write_transaction()?;
        self.register_recording(
            &id,
            data,
            text(&data["title"]),
            text(&data["artist"]),
            data["duration"].as_f64().unwrap_or_default(),
        )?;
        let aliases = self.recording_aliases(&id)?;
        let mut lookup = BTreeSet::new();
        for alias in &aliases {
            lookup.extend(self.recording_aliases(alias)?);
        }
        let exists = self.collection_has("has_like", &json!({"aliases":lookup}))?;
        let mut data = data.clone();
        clean_urls(&mut data, &["cover_url", "preview_url"]);
        data["album_id"] = json!(if truthy(&data["album_id"]) {
            value_id(&data["album_id"])
        } else {
            String::new()
        });
        data["duration"] = json!(number(&data["duration"]));
        let plan = collection(
            "toggle_like",
            &json!({"id":id, "aliases":aliases, "exists":exists, "data":data}),
        )?;
        self.apply(&plan["statement"])?;
        if plan["active"] == true {
            self.apply(&history("undislike", &json!({"id":id}), Value::Null)?)?;
        }
        transaction.commit().map_err(sql_error)?;
        Ok(LibraryMutation::taste(json!({"liked":plan["active"]})))
    }

    fn toggle_album(&self, album: &Value) -> io::Result<LibraryMutation> {
        let id = value_id(&album["id"]);
        if id.is_empty() {
            return Ok(LibraryMutation::unchanged(json!({"saved":false})));
        }
        let transaction = self.write_transaction()?;
        let exists = self.collection_has("has_album", &json!({"id":id}))?;
        let mut data = album.clone();
        clean_urls(
            &mut data,
            &[
                "cover_url",
                "cover_xl",
                "cover_big",
                "cover_medium",
                "cover",
            ],
        );
        data["artist_id"] = json!(value_id(&album["artist"]["id"]));
        data["track_count"] = json!(number(&album["track_count"]));
        let plan = collection(
            "toggle_album",
            &json!({"id":id,"exists":exists,"data":data}),
        )?;
        self.apply(&plan["statement"])?;
        transaction.commit().map_err(sql_error)?;
        Ok(LibraryMutation::saved(json!({"saved":plan["active"]})))
    }

    fn toggle_artist(&self, artist: &Value) -> io::Result<LibraryMutation> {
        let id = value_id(&artist["id"]);
        if id.is_empty() || !truthy(&artist["id"]) {
            return Ok(LibraryMutation::unchanged(json!({"followed":false})));
        }
        let transaction = self.write_transaction()?;
        let exists = self.collection_has("has_artist", &json!({"id":id}))?;
        let mut data = artist.clone();
        clean_urls(&mut data, &["picture_url"]);
        let plan = collection(
            "toggle_artist",
            &json!({"id":id,"exists":exists,"data":data}),
        )?;
        self.apply(&plan["statement"])?;
        transaction.commit().map_err(sql_error)?;
        Ok(LibraryMutation::saved(json!({"followed":plan["active"]})))
    }

    fn create_playlist(&self, name: &str, description: &str) -> io::Result<LibraryMutation> {
        if name.is_empty() {
            return Ok(LibraryMutation::unchanged(Value::Null));
        }
        let new = self.rows(&json!({"sql":"SELECT 'pl_'||lower(hex(randomblob(16))) AS id, strftime('%Y-%m-%dT%H:%M:%fZ','now') AS created_at"}))?.pop().ok_or_else(|| io::Error::other("Unable to make a playlist ID"))?;
        let request = json!({"id":new["id"],"data":{
            "name":canonical_playlist(name), "description":canonical_playlist(description), "created_at":new["created_at"]
        }});
        let mut plan = collection("create_playlist", &request)?;
        self.apply(&plan["statement"])?;
        Ok(LibraryMutation::saved(plan["playlist"].take()))
    }

    fn update_playlist(&self, id: &str, changes: &Value) -> io::Result<LibraryMutation> {
        if let Some(order) = changes.get("trackOrder") {
            let Some(ids) = order.as_array() else {
                return Ok(LibraryMutation::unchanged(Value::Null));
            };
            if id.is_empty()
                || ids.is_empty()
                || ids.len() > 50000
                || changes.as_object().map_or(0, |v| v.len()) != 1
            {
                return Ok(LibraryMutation::unchanged(Value::Null));
            }
            let tx = self.write_transaction()?;
            let current: Vec<String> = {
                let mut stmt=tx.prepare("SELECT track_deezer_id FROM playlist_tracks WHERE playlist_id=? ORDER BY position,added_at").map_err(sql_error)?;
                let rows = stmt.query_map([id], |row| row.get(0)).map_err(sql_error)?;
                rows.collect::<Result<_, _>>().map_err(sql_error)?
            };
            let mut keys: std::collections::HashSet<&str> =
                current.iter().map(String::as_str).collect();
            if current.len() != ids.len()
                || !ids
                    .iter()
                    .all(|v| v.as_str().is_some_and(|k| keys.remove(k)))
            {
                return Ok(LibraryMutation::unchanged(Value::Null));
            }
            {
                let mut stmt=tx.prepare("UPDATE playlist_tracks SET position=? WHERE playlist_id=? AND track_deezer_id=?").map_err(sql_error)?;
                for (i, key) in ids.iter().enumerate() {
                    stmt.execute(rusqlite::params![i as i64, id, key.as_str().unwrap()])
                        .map_err(sql_error)?;
                }
            }
            let playlist = self
                .playlists(Some(id))?
                .pop()
                .ok_or_else(|| io::Error::other("Missing playlist"))?;
            tx.commit().map_err(sql_error)?;
            return Ok(LibraryMutation::saved(playlist));
        }
        let name = changes.get("name");
        let description = changes.get("description");
        let cover = changes.get("cover_url");
        if id.is_empty()
            || name.is_some_and(|name| text(name).trim().is_empty())
            || description.is_some_and(|description| !description.is_string())
            || cover.is_some_and(|cover| !is_cover(cover))
            || (name.is_none() && description.is_none() && cover.is_none())
        {
            return Ok(LibraryMutation::unchanged(Value::Null));
        }
        let mut data = changes.clone();
        if let Some(name) = name {
            data["canonical_name"] = json!(canonical_playlist(text(name)));
        }
        let statement = collection("update_playlist", &json!({"id":id,"data":data}))?;
        if statement.is_null() {
            return Ok(LibraryMutation::unchanged(Value::Null));
        }
        self.apply(&statement)?;
        if self.changes() == 0 {
            return Ok(LibraryMutation::unchanged(Value::Null));
        }
        Ok(LibraryMutation::saved(
            self.playlists(Some(id))?.pop().unwrap_or_default(),
        ))
    }
}

fn journal_track(data: &Value, track: &Value) -> Value {
    let id = if truthy(&track["id"]) {
        &track["id"]
    } else {
        &track["deezer_id"]
    };
    json!({"id":value_id(id),"data":data})
}

fn playback_origin(value: &Value) -> Value {
    let kind = text(&value["kind"]);
    let id = super::taste_policy::context_id(&value["id"]);
    match kind {
        "playlist" | "album" | "artist" if id.is_empty() => Value::Null,
        "playlist" | "album" | "artist" | "library" | "search" | "wave" | "manual" => {
            json!({"kind":kind,"id":id})
        }
        _ => Value::Null,
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::String(value) => !value.is_empty(),
        Value::Number(value) => value.as_f64() != Some(0.0),
        _ => true,
    }
}

fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Null => None,
        Value::Bool(value) => Some(f64::from(u8::from(*value))),
        Value::String(value) if value.trim().is_empty() => Some(0.0),
        Value::String(value) => value
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite()),
        _ => value.as_f64(),
    }
}

pub(super) fn clean_urls(value: &mut Value, fields: &[&str]) {
    for &field in fields {
        value[field] = json!(clean_url(text(&value[field])));
    }
}

pub(super) fn clean_url(input: &str) -> std::borrow::Cow<'_, str> {
    if input.starts_with("http://127.0.0.1") && input.contains("?url=") {
        if let Some((_, query)) = input.split_once('?') {
            if let Some((_, value)) =
                form_urlencoded::parse(query.split('#').next().unwrap_or_default().as_bytes())
                    .find(|(key, value)| key == "url" && !value.is_empty())
            {
                return std::borrow::Cow::Owned(value.into_owned());
            }
        }
    }
    std::borrow::Cow::Borrowed(input)
}

fn is_cover(value: &Value) -> bool {
    value.as_str().is_some_and(|cover| {
        cover.is_empty()
            || (cover.encode_utf16().count() <= 750_000
                && [
                    "data:image/jpeg;base64,",
                    "data:image/png;base64,",
                    "data:image/webp;base64,",
                ]
                .iter()
                .any(|prefix| cover.starts_with(prefix)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn liking_a_disliked_track_commits_both_changes_or_neither() -> io::Result<()> {
        let db = Library::open(None)?;
        let track = json!({"id":"yt_song","deezer_id":"yt_song","title":"Song","artist":"Artist"});
        let write = |command| db.write_local(command, std::slice::from_ref(&track));
        let ids = |command| db.read_local(command, &[], &[]).map(Option::unwrap);
        write("db:dislikeTrack")?;
        db.run(
            "CREATE TRIGGER reject_undo BEFORE DELETE ON disliked_tracks
             BEGIN SELECT RAISE(ABORT, 'undo rejected'); END",
            &Value::Null,
        )?;
        assert!(write("db:toggleLikeTrack").is_err());
        assert_eq!(ids("db:getLikedTrackIds")?, json!([]));
        assert_eq!(ids("db:getDislikedTrackIds")?, json!(["yt_song"]));

        db.run("DROP TRIGGER reject_undo", &Value::Null)?;
        assert_eq!(
            write("db:toggleLikeTrack")?.unwrap().value,
            json!({"liked":true})
        );
        assert_eq!(ids("db:getLikedTrackIds")?, json!(["yt_song"]));
        assert_eq!(ids("db:getDislikedTrackIds")?, json!([]));
        assert_eq!(
            write("db:toggleLikeTrack")?.unwrap().value,
            json!({"liked":false})
        );
        assert_eq!(ids("db:getDislikedTrackIds")?, json!([]));
        Ok(())
    }

    #[test]
    fn neutral_final_checkpoint_survives_retries_and_late_progress() -> io::Result<()> {
        let db = Library::open(None)?;
        let save = |neutral: bool| -> io::Result<bool> {
            Ok(db
                .write_local(
                    "db:recordPlaybackSession",
                    &[json!({
                        "sessionId":"one", "playedSeconds":31, "tasteNeutral":neutral,
                        "track":{"id":"a","title":"Track","artist":"Artist","duration":120}
                    })],
                )?
                .unwrap()
                .changed)
        };
        assert!(save(false)?);
        assert!(save(true)?);
        assert!(!save(true)?);
        assert!(!save(false)?);
        let flags: (i64, i64, i64) = db
            .connection
            .query_one(
                "SELECT taste_neutral, counted, skipped FROM playback_sessions",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(sql_error)?;
        assert_eq!(flags, (1, 1, 0));
        let stats = db.read_local("db:getStats", &[], &[])?.unwrap();
        assert_eq!(stats["totalPlays"].as_f64(), Some(1.0));
        assert_eq!(stats["todaySeconds"].as_f64(), Some(31.0));
        Ok(())
    }

    #[test]
    fn statistics_count_sessions_independently_of_history() -> io::Result<()> {
        let db = Library::open(None)?;
        let stats = || db.read_local("db:getStats", &[], &[]).map(Option::unwrap);
        let save = |id: &str, artist: &str, seconds: f64| {
            db.write_local(
                "db:recordPlaybackSession",
                &[json!({
                    "sessionId":id, "playedSeconds":seconds,
                    "track":{"id":id,"title":"Track","artist":{"name":artist},"duration":40},
                    "repeated":id=="b", "completed":seconds>=40.0
                })],
            )
        };
        save("a", "Кино", 19.9)?;
        let early = stats()?;
        assert_eq!(early["weekly"]["plays"].as_f64(), Some(0.0));
        assert_eq!(early["todaySeconds"].as_f64(), Some(19.9));
        save("a", "Кино", 20.0)?;
        save("b", "КИНО", 40.0)?;
        save("b", "КИНО", 40.0)?;
        db.write_local("db:clearListeningHistory", &[])?;
        let result = stats()?;
        assert_eq!(result["totalPlays"].as_f64(), Some(2.0));
        assert_eq!(result["weekly"]["plays"].as_f64(), Some(2.0));
        assert_eq!(result["weekly"]["uniqueArtists"].as_f64(), Some(1.0));
        assert_eq!(result["weekly"]["repeats"].as_f64(), Some(1.0));
        assert_eq!(result["weekly"]["completions"].as_f64(), Some(1.0));
        assert_eq!(result["weekly"]["measuredSeconds"].as_f64(), Some(60.0));
        Ok(())
    }

    #[test]
    fn reorder_rejects_stale_and_duplicate_ids() -> io::Result<()> {
        let db = Library::open(None)?;
        let id = db
            .write_local("db:createPlaylist", &[json!("Order")])?
            .unwrap()
            .value["id"]
            .clone();
        for key in ["a", "b", "c"] {
            db.write_local(
                "db:addTrackToPlaylist",
                &[
                    id.clone(),
                    json!({"deezer_id":key,"title":key,"artist":"one"}),
                ],
            )?;
        }
        for order in [
            json!(["c", "a"]),
            json!(["c", "a", "a"]),
            json!(["c", "a", "d"]),
        ] {
            assert!(
                !db.write_local(
                    "db:updatePlaylist",
                    &[id.clone(), json!({"trackOrder":order})]
                )?
                .unwrap()
                .changed
            );
        }
        assert!(
            db.write_local(
                "db:updatePlaylist",
                &[id.clone(), json!({"trackOrder":["b","c","a"]})]
            )?
            .unwrap()
            .changed
        );
        let tracks = db.read_local("db:getPlaylistTracks", &[id], &[])?.unwrap();
        assert_eq!(tracks[0]["track_deezer_id"], "b");
        assert_eq!(tracks[2]["track_deezer_id"], "a");
        Ok(())
    }

    #[test]
    fn playlist_edit_is_atomic_and_preserves_its_tracks() -> io::Result<()> {
        let library = Library::open(None)?;
        let create = library
            .write_local("db:createPlaylist", &[json!("Original"), json!("Imported")])?
            .unwrap();
        let id = create.value["id"].clone();
        let track = json!({"deezer_id":"sc_123","title":"Track","artist":"Artist"});
        let added = library
            .write_local("db:addTrackToPlaylist", &[id.clone(), track])?
            .unwrap();
        assert!(added.changed && added.taste_changed);
        let edit = |changes: Value| {
            library
                .write_local("db:updatePlaylist", &[id.clone(), changes])
                .map(Option::unwrap)
        };
        for invalid in [
            json!({"name":"Changed","cover_url":"https://example.com/art"}),
            json!({"name":" ","description":"Do not save"}),
        ] {
            let result = edit(invalid)?;
            assert!(!result.changed);
            assert!(result.value.is_null());
        }
        let cover = "data:image/jpeg;base64,aW1hZ2U=";
        let result = edit(json!({"name":" Renamed &amp; trimmed ","cover_url":cover}))?;
        assert!(result.changed);
        assert_eq!(result.value["name"], "Renamed & trimmed");
        assert_eq!(result.value["description"], "Imported");
        assert_eq!(result.value["cover_url"], cover);
        assert_eq!(result.value["track_count"], 1);
        let tracks = library
            .read_local("db:getPlaylistTracks", &[id], &[])?
            .unwrap();
        assert_eq!(tracks[0]["title"], "Track");
        Ok(())
    }
}
