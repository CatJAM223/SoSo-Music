use super::{bind, cell_to_json, sql_error, Library};
use crate::text::canonical_playlist;
use serde_json::{json, Map, Value};
use soso_compute_core::library_command;
use std::{collections::BTreeSet, fmt::Write, io};

impl Library {
    pub fn cached_lyrics(&self, key: &str) -> io::Result<Option<Value>> {
        use rusqlite::OptionalExtension;
        let text: Option<String> = self
            .connection
            .query_row(
                "SELECT lyrics_json FROM lyrics_cache WHERE cache_key = ?",
                [key],
                |row| row.get(0),
            )
            .optional()
            .map_err(sql_error)?;
        Ok(text
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .filter(|v| v.as_array().is_some_and(|a| !a.is_empty())))
    }

    pub fn read_local(
        &self,
        command: &str,
        args: &[Value],
        missing: &[usize],
    ) -> io::Result<Option<Value>> {
        let first = args.first().unwrap_or(&Value::Null);
        let value = match command {
            "tastePolicy:get" => self.taste_policy()?,
            "db:getLibraryPage" => self.page(first)?,
            "db:getSearchHistory" => self.search_history(first)?,
            "db:getListeningHistory" => self.listening_history(
                args.first().filter(|_| !missing.contains(&0)),
                args.get(1).unwrap_or(&Value::Null),
            )?,
            "db:getLibraryStats" => self
                .collection_rows("stats", &json!({}))?
                .pop()
                .unwrap_or_default(),
            "db:getStats" => self.listening_stats()?,
            "db:getLibraryPlaybackRows" => self.playback_tracks(first)?,
            "db:getSavedAlbumIds" => self.collection_ids("album_ids", "album_id", &json!({}))?,
            "db:getArtistMembership" => {
                Value::Array(self.collection_rows("artist_membership", &json!({}))?)
            }
            "db:getLikedTrackIds" => self.collection_ids("liked_ids", "id", &json!({}))?,
            "db:getLikedTracks" => {
                let snapshot = self.connection.unchecked_transaction().map_err(sql_error)?;
                let mut rows = self.collection_rows("liked_tracks", &json!({}))?;
                self.attach_recordings(&mut rows, "deezer_id")?;
                snapshot.commit().map_err(sql_error)?;
                Value::Array(rows)
            }
            "db:isTrackLiked" => json!(self.has_like(&value_id(first))?),
            "db:getDislikedTrackIds" => {
                let plan = super::journal::history("disliked", &Value::Null, Value::Null)?;
                let ids: Vec<_> = self
                    .rows(&plan)?
                    .into_iter()
                    .map(|row| value_id(&row["track_id"]))
                    .collect();
                json!(ids)
            }
            "db:isTrackDisliked" => {
                let id = value_id(first);
                let plan = super::journal::history("has_dislike", &json!({"id":id}), Value::Null)?;
                json!(
                    !id.is_empty() && first.as_f64() != Some(0.0) && !self.rows(&plan)?.is_empty()
                )
            }
            "db:getSavedAlbums" => Value::Array(self.collection_rows("saved_albums", &json!({}))?),
            "db:isAlbumSaved" => {
                json!(self.collection_has("has_album", &json!({"id":value_id(first)}))?)
            }
            "db:getFollowedArtists" => {
                let mut artists = self.collection_rows("followed_artists", &json!({}))?;
                for artist in &mut artists {
                    if artist["picture_url"].is_null() {
                        artist["picture_url"] = json!("");
                    }
                }
                Value::Array(artists)
            }
            "db:isArtistFollowed" => {
                let id = value_id(first);
                json!(
                    !id.is_empty()
                        && first.as_f64() != Some(0.0)
                        && self.collection_has("has_artist", &json!({"id":id}))?
                )
            }
            "db:getPlaylists" => Value::Array(self.playlists(None)?),
            "db:getTrackPlaylistIds" => {
                let id = value_id(first);
                if (!first.is_string() && !first.is_number()) || id.encode_utf16().count() > 200 {
                    json!([])
                } else {
                    self.collection_ids("track_playlist_ids", "playlist_id", &json!({"id":id}))?
                }
            }
            "db:getPlaylistTracks" => {
                let Some(id) = first.as_str().filter(|id| !id.is_empty()) else {
                    return Ok(Some(json!([])));
                };
                let snapshot = self.connection.unchecked_transaction().map_err(sql_error)?;
                let tracks = self.playlist_tracks(id)?;
                snapshot.commit().map_err(sql_error)?;
                Value::Array(tracks)
            }
            _ => return Ok(None),
        };
        Ok(Some(value))
    }

    fn listening_stats(&self) -> io::Result<Value> {
        let snapshot = self.connection.unchecked_transaction().map_err(sql_error)?;
        let query = policy(json!({"op":"stats_overview"}))?;
        let overview = self.rows(&query)?.pop().unwrap_or_default();
        let detail = policy(json!({"op":"stats_details", "overview":overview}))?;
        let facts = if let Some(detail) = detail.as_object() {
            let mut rows = Map::new();
            for (key, statement) in detail {
                rows.insert(key.clone(), Value::Array(self.rows(statement)?));
            }
            Value::Object(rows)
        } else {
            Value::Null
        };
        snapshot.commit().map_err(sql_error)?;
        policy(json!({"op":"stats_summary", "overview":overview, "facts":facts}))
    }

    pub fn page(&self, request: &Value) -> io::Result<Value> {
        let plan = policy(json!({"op":"page", "output":"page", "request":request}))?;
        // Keep the count, page and alias lookups on one snapshot while Node writes.
        let snapshot = self.connection.unchecked_transaction().map_err(sql_error)?;
        let total = self
            .rows(&plan["count"])?
            .first()
            .and_then(|row| row["n"].as_u64())
            .ok_or_else(|| io::Error::other("Missing library count"))?;
        let mut items = self.rows(&plan["rows"])?;
        let kind = &plan["request"]["kind"];
        match kind.as_str() {
            Some("playlists") => {
                for item in &mut items {
                    canonical_fields(item, &["name", "description"]);
                }
            }
            Some("tracks") => self.attach_recordings(&mut items, "deezer_id")?,
            _ => {}
        }
        snapshot.commit().map_err(sql_error)?;
        let offset = &plan["request"]["offset"];
        let next_offset = policy(json!({
            "op":"next_offset", "count":items.len(), "total":total, "offset":offset
        }))?;
        let mut page =
            json!({"kind":kind, "total":total, "offset":offset, "nextOffset":next_offset});
        page["items"] = Value::Array(items);
        Ok(page)
    }

    fn playback_tracks(&self, request: &Value) -> io::Result<Value> {
        let mut request = request.as_object().cloned().unwrap_or_default();
        request.insert("kind".into(), json!("tracks"));
        request.insert("offset".into(), json!(0));
        request.insert("limit".into(), json!(100));
        let plan = policy(json!({"op":"page", "output":"compact", "request":request}))?;
        let snapshot = self.connection.unchecked_transaction().map_err(sql_error)?;
        let mut rows = self.rows(&plan["rows"])?;
        self.attach_recordings(&mut rows, "deezer_id")?;
        snapshot.commit().map_err(sql_error)?;
        let rows: Vec<_> = rows
            .into_iter()
            .map(|mut row| {
                const FIELDS: [&str; 8] = [
                    "deezer_id",
                    "title",
                    "artist",
                    "album",
                    "album_id",
                    "cover_url",
                    "preview_url",
                    "duration",
                ];
                let mut cells: Vec<_> = FIELDS.iter().map(|&field| row[field].take()).collect();
                if let Some(recording) = row.get_mut("recordingId") {
                    cells.push(recording.take());
                }
                Value::Array(cells)
            })
            .collect();
        Ok(Value::Array(rows))
    }

    pub(super) fn playlists(&self, id: Option<&str>) -> io::Result<Vec<Value>> {
        let mut rows = self.collection_rows(
            "playlists",
            &id.map_or_else(|| json!({}), |id| json!({"id":id})),
        )?;
        for item in &mut rows {
            canonical_fields(item, &["name", "description"]);
        }
        Ok(rows)
    }

    pub(super) fn playlist_tracks(&self, id: &str) -> io::Result<Vec<Value>> {
        let mut tracks = self.collection_rows("playlist_tracks", &json!({"id":id}))?;
        for track in &mut tracks {
            canonical_fields(track, &["title", "artist"]);
        }
        self.attach_recordings(&mut tracks, "track_deezer_id")?;
        Ok(tracks)
    }

    pub(super) fn collection_rows(&self, action: &str, request: &Value) -> io::Result<Vec<Value>> {
        let plan = collection(action, request)?;
        self.rows(&plan)
    }

    fn collection_ids(&self, action: &str, column: &str, request: &Value) -> io::Result<Value> {
        let ids: Vec<_> = self
            .collection_rows(action, request)?
            .into_iter()
            .map(|mut row| match row[column].take() {
                id @ Value::String(_) => id,
                other => Value::String(value_id(&other)),
            })
            .collect();
        Ok(Value::Array(ids))
    }

    pub(super) fn collection_has(&self, action: &str, request: &Value) -> io::Result<bool> {
        Ok(!self.collection_rows(action, request)?.is_empty())
    }

    pub(super) fn has_like(&self, id: &str) -> io::Result<bool> {
        self.collection_has("has_like", &json!({"aliases":self.recording_aliases(id)?}))
    }

    pub(super) fn recording_aliases(&self, id: &str) -> io::Result<BTreeSet<String>> {
        let mut aliases = BTreeSet::from([id.to_owned()]);
        let roots = self.rows(&json!({
            "sql":"SELECT DISTINCT recording_id FROM provider_tracks WHERE legacy_id=? LIMIT 2",
            "params":[id]
        }))?;
        if let [root] = roots.as_slice() {
            for row in self.rows(&json!({
                "sql":"SELECT provider, provider_id, legacy_id FROM provider_tracks WHERE recording_id=?",
                "params":[root["recording_id"]]
            }))? {
                aliases.insert(value_id(&row["legacy_id"]));
                let prefix = match row["provider"].as_str() {
                    Some("youtube") => "yt_",
                    Some("soundcloud") => "sc_",
                    _ => "",
                };
                aliases.insert(format!("{prefix}{}", value_id(&row["provider_id"])));
            }
        }
        Ok(aliases)
    }

    pub fn search_history(&self, limit: &Value) -> io::Result<Value> {
        let limit = limit.as_f64().filter(|value| *value > 0.0).unwrap_or(10.0);
        let plan =
            policy(json!({"op":"collection", "action":"search_history", "data":{"limit":limit}}))?;
        Ok(Value::Array(self.rows(&plan)?))
    }

    pub fn listening_history(&self, limit: Option<&Value>, unique: &Value) -> io::Result<Value> {
        let plan = policy(json!({"op":"history", "request":{
            "op":"history_read", "data":{"limit":limit.cloned().unwrap_or(json!(50)), "unique":unique}
        }}))?;
        let snapshot = self.connection.unchecked_transaction().map_err(sql_error)?;
        let mut rows = self.rows(&plan)?;
        self.attach_recordings(&mut rows, "track_id")?;
        snapshot.commit().map_err(sql_error)?;
        Ok(Value::Array(rows))
    }

    pub(super) fn rows(&self, plan: &Value) -> io::Result<Vec<Value>> {
        let sql = plan["sql"]
            .as_str()
            .ok_or_else(|| io::Error::other("Missing library query"))?;
        let mut statement = self.connection.prepare(sql).map_err(sql_error)?;
        bind(&mut statement, &plan["params"])?;
        let columns: Vec<_> = statement.column_names().map(str::to_owned).collect();
        let mut cursor = statement.raw_query();
        let mut rows = Vec::new();
        while let Some(row) = cursor.next().map_err(sql_error)? {
            let record = columns
                .iter()
                .enumerate()
                .map(|(index, column)| {
                    row.get_ref(index)
                        .map(|cell| (column.clone(), cell_to_json(cell)))
                        .map_err(sql_error)
                })
                .collect::<io::Result<Map<String, Value>>>()?;
            rows.push(Value::Object(record));
        }
        Ok(rows)
    }

    pub(super) fn attach_recordings(&self, rows: &mut [Value], id_field: &str) -> io::Result<()> {
        let mut lookup = self
            .connection
            .prepare("SELECT recording_id FROM provider_tracks WHERE provider=? AND provider_id=?")
            .map_err(sql_error)?;
        for row in rows {
            let id = row[id_field].as_str().unwrap_or_default();
            let (provider, id) = provider_ref(row, id);
            let result = lookup.query_row([provider, id], |row| row.get::<_, String>(0));
            match result {
                Ok(recording)
                    if !recording.is_empty() && recording != recording_key(provider, id) =>
                {
                    row["recordingId"] = json!(recording);
                }
                Ok(_) | Err(rusqlite::Error::QueryReturnedNoRows) => {}
                Err(error) => return Err(sql_error(error)),
            }
        }
        Ok(())
    }
}

pub(super) fn collection(action: &str, request: &Value) -> io::Result<Value> {
    let mut request = request.as_object().cloned().unwrap_or_default();
    request.insert("op".into(), json!("collection"));
    request.insert("action".into(), json!(action));
    policy(Value::Object(request))
}

fn canonical_fields(row: &mut Value, fields: &[&str]) {
    for &field in fields {
        row[field] = json!(canonical_playlist(row[field].as_str().unwrap_or_default()));
    }
}

pub(super) fn value_id(value: &Value) -> String {
    match value {
        Value::String(id) => id.clone(),
        Value::Number(id) => id.to_string(),
        _ => String::new(),
    }
}

pub(super) fn policy(request: Value) -> io::Result<Value> {
    let response =
        library_command(&request).ok_or_else(|| io::Error::other("Invalid library request"))?;
    if let Some(error) = response["error"].as_str() {
        return Err(io::Error::other(error));
    }
    Ok(response)
}

pub(super) fn provider_ref<'a>(row: &Value, id: &'a str) -> (&'static str, &'a str) {
    if let Some(id) = id.strip_prefix("yt_") {
        return ("youtube", id);
    }
    if let Some(id) = id.strip_prefix("sc_") {
        return ("soundcloud", id);
    }
    let preview = ["preview_url", "preview", "stream_url", "resolvedStreamUrl"]
        .iter()
        .filter_map(|field| row[*field].as_str())
        .find(|value| !value.is_empty())
        .unwrap_or_default();
    let cover = [
        &row["cover_url"],
        &row["cover"],
        &row["album"]["cover"],
        &row["album"]["cover_medium"],
        &row["album"]["cover_big"],
        &row["album"]["cover_xl"],
        &row["artist"]["picture"],
        &row["artist"]["picture_medium"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find(|value| !value.is_empty())
    .unwrap_or_default();
    let matches = |url: &str, domains: &[&str]| domains.iter().any(|domain| url.contains(domain));
    let provider = match row["source"].as_str() {
        Some("youtube") => "youtube",
        Some("soundcloud") => "soundcloud",
        Some("deezer") => "deezer",
        _ if matches(preview, &["youtube.com", "youtu.be", "googlevideo.com"]) => "youtube",
        _ if matches(preview, &["soundcloud.com", "sndcdn.com"]) => "soundcloud",
        _ if matches(preview, &["dzcdn.net", "deezer.com"]) => "deezer",
        _ if matches(cover, &["ytimg.com", "ggpht.com", "googleusercontent.com"]) => "youtube",
        _ if matches(cover, &["sndcdn.com"]) => "soundcloud",
        _ if matches(cover, &["dzcdn.net", "deezer.com"]) => "deezer",
        _ => "soundcloud",
    };
    (
        provider,
        if provider == "deezer" {
            id.strip_prefix("dz_").unwrap_or(id)
        } else {
            id
        },
    )
}

pub(super) fn recording_key(provider: &str, id: &str) -> String {
    let mut key = format!("rec:{provider}:");
    for byte in id.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            key.push(char::from(byte));
        } else {
            write!(key, "%{byte:02X}").unwrap();
        }
    }
    key
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taste_playlist_reads_tracks_with_artwork_and_restores_by_provider_id() {
        let library = Library::open(None).unwrap();
        let id = json!(soso_compute_core::TASTE_EXCLUSIONS_PLAYLIST_ID);
        let rows = || {
            library
                .read_local("db:getPlaylistTracks", std::slice::from_ref(&id), &[])
                .unwrap()
                .unwrap()
        };
        for rule in [
            json!({"scope":"playlist","id":"p","excluded":true}),
            json!({"scope":"track","id":"sc_old","label":"Legacy — Artist","excluded":true}),
            json!({"scope":"track","id":"sc_456","label":"old label","excluded":true,
                "recording":{"title":"Song","artist":"Artist","duration":216}}),
        ] {
            library.set_taste_excluded(&rule).unwrap();
        }
        library.run("INSERT INTO listening_history(track_id,title,artist,cover_url,album) VALUES ('sc_456','Title','Artist','https://example.com/art.jpg','Album')", &json!([])).unwrap();
        let tracks = rows();
        assert_eq!(tracks.as_array().unwrap().len(), 2);
        assert_eq!(tracks[0]["track_deezer_id"], "sc_456");
        assert_eq!(tracks[0]["title"], "Song");
        assert_eq!(tracks[0]["duration"].as_f64(), Some(216.0));
        assert_eq!(tracks[0]["album"], "Album");
        assert_eq!(tracks[0]["cover_url"], "https://example.com/art.jpg");
        assert_eq!(tracks[1]["title"], "Legacy");
        assert_eq!(tracks[1]["artist"], "Artist");
        assert_eq!(
            library
                .write_local("db:deletePlaylist", std::slice::from_ref(&id))
                .unwrap()
                .unwrap()
                .value,
            false
        );
        library
            .set_taste_excluded(&json!({"scope":"track","id":"sc_456","excluded":false}))
            .unwrap();
        assert_eq!(rows().as_array().unwrap().len(), 1);
    }

    #[test]
    fn disliked_playlist_is_read_only_through_native_commands() {
        let library = Library::open(None).unwrap();
        let id = json!(soso_compute_core::DISLIKED_PLAYLIST_ID);
        let track =
            json!({"id":"42","title":"Song","artist":"Artist","source":"deezer","duration":216});
        assert_eq!(
            library
                .write_local("db:dislikeTrack", &[track])
                .unwrap()
                .unwrap()
                .value,
            true
        );
        let playlist = library
            .read_local("db:getPlaylistTracks", std::slice::from_ref(&id), &[])
            .unwrap()
            .unwrap();
        assert_eq!(playlist[0]["track_deezer_id"], "42");
        assert_eq!(playlist[0]["source"], "deezer");
        assert_eq!(playlist[0]["duration"], 216.0);
        for action in [
            "db:setPlaylistCover",
            "db:deletePlaylist",
            "db:addTrackToPlaylist",
            "db:removeTrackFromPlaylist",
        ] {
            assert_eq!(
                library
                    .write_local(action, &[id.clone(), json!("42")])
                    .unwrap()
                    .unwrap()
                    .value,
                false
            );
        }
        assert_eq!(
            library
                .write_local("db:updatePlaylist", &[id.clone(), json!({"name":"Other"})])
                .unwrap()
                .unwrap()
                .value,
            Value::Null
        );
        assert_eq!(
            library
                .read_local("db:getPlaylists", &[], &[])
                .unwrap()
                .unwrap(),
            json!([])
        );
        library
            .write_local("db:undislikeTrack", &[json!("42")])
            .unwrap();
        assert_eq!(
            library
                .read_local("db:getPlaylistTracks", &[id], &[])
                .unwrap()
                .unwrap(),
            json!([])
        );
    }

    #[test]
    fn reads_committed_library_and_history_with_recording_aliases() {
        let profile = tempfile::tempdir().unwrap();
        let path = profile.path().join("library.sqlite");
        let writer = Library::open(Some(&path)).unwrap();
        let reader = Library::open_read_only(&path).unwrap();
        assert!(reader
            .run("DELETE FROM liked_tracks", &Value::Null)
            .is_err());
        writer.run(
            "BEGIN;
             INSERT INTO recordings (id, title, artist, duration)
               VALUES ('rec:soundcloud:1', 'Song', 'Artist', 180);
             INSERT INTO provider_tracks (provider, provider_id, legacy_id, recording_id)
               VALUES ('youtube', 'abc', 'yt_abc', 'rec:soundcloud:1');
             INSERT INTO liked_tracks (deezer_id,title,artist)
               VALUES ('yt_abc','МУЗЫКА','Artist'), ('sc_2','Another','Artist');
             INSERT INTO playlists (id,name,description) VALUES ('p','Ïðèâåò','&amp;');
             INSERT INTO listening_history (track_id,title,artist,source)
               VALUES ('yt_abc','Old','Artist','soundcloud'), ('yt_abc','New','Artist','soundcloud');
             INSERT INTO search_history (query) VALUES ('музыка');
             COMMIT;",
            &Value::Null,
        ).unwrap();

        let page = reader
            .page(&json!({"kind":"tracks", "query":"музыка", "limit":1}))
            .unwrap();
        assert_eq!(page["total"], 1);
        assert_eq!(page["nextOffset"], Value::Null);
        assert_eq!(page["items"][0]["recordingId"], "rec:soundcloud:1");
        let rows = reader
            .read_local(
                "db:getLibraryPlaybackRows",
                &[json!({"query":"музыка"})],
                &[],
            )
            .unwrap()
            .unwrap();
        assert_eq!(rows[0][0], "yt_abc");
        assert_eq!(rows[0][8], "rec:soundcloud:1");
        assert_eq!(
            reader
                .read_local("db:isTrackLiked", &[json!("yt_abc")], &[])
                .unwrap(),
            Some(json!(true))
        );
        assert_eq!(
            reader.read_local("db:toggleLikeTrack", &[], &[]).unwrap(),
            None
        );
        let page = reader
            .page(&json!({"kind":"tracks", "sort":"oldest", "limit":1}))
            .unwrap();
        assert_eq!(page["total"], 2);
        assert_eq!(page["nextOffset"], 1);

        let page = reader
            .page(&json!({"kind":"playlists", "query":"привет"}))
            .unwrap();
        assert_eq!(page["items"][0]["name"], "Привет");
        assert_eq!(page["items"][0]["description"], "&");
        assert_eq!(
            reader.search_history(&Value::Null).unwrap()[0]["query"],
            "музыка"
        );
        let history = reader.listening_history(None, &json!(true)).unwrap();
        assert_eq!(history.as_array().unwrap().len(), 1);
        assert_eq!(history[0]["title"], "New");
        assert_eq!(history[0]["recordingId"], "rec:soundcloud:1");
        assert!(reader.page(&json!({"kind":"tracks", "limit":201})).is_err());
    }
}
