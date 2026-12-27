use super::{
    reads::{policy, provider_ref, recording_key, value_id},
    sql_error,
    writes::clean_url,
    Library, LibraryMutation,
};
use serde_json::{json, Map, Value};
use soso_compute_core::library_command;
use std::{collections::HashMap, io};

impl Library {
    pub fn export_backup(&self) -> io::Result<Value> {
        let snapshot = self.connection.unchecked_transaction().map_err(sql_error)?;
        let mut liked = self.collection_rows("liked_tracks", &json!({}))?;
        self.attach_recordings(&mut liked, "deezer_id")?;
        let albums = self.collection_rows("saved_albums", &json!({}))?;
        let artists = self.collection_rows("followed_artists", &json!({}))?;
        let playlists = self.playlists(None)?;
        let mut playlist_tracks = Vec::new();
        for playlist in &playlists {
            playlist_tracks.extend(self.playlist_tracks(&value_id(&playlist["id"]))?);
        }
        let mut result = library_command(
            &json!({"op":"backup","action":"export","timestamp":self.timestamp()?,"counts":{
                "tracks":liked.len(), "albums":albums.len(), "artists":artists.len(),
                "playlists":playlists.len(), "playlistTracks":playlist_tracks.len()
            }}),
        )
        .ok_or_else(|| io::Error::other("Invalid library export"))?;
        if result["success"] == true {
            result["payload"]["data"] = json!({
                "liked_tracks":liked, "saved_albums":albums, "followed_artists":artists, "playlists":playlists,
                "playlist_tracks":playlist_tracks, "search_history":self.search_history(&json!(100))?,
                "taste_exclusions":self.read_taste_policy()?["exclusions"],
                "recording_aliases":self.rows(&json!({"sql":
                    "SELECT p.*,r.title,r.artist,r.duration FROM provider_tracks p JOIN recordings r ON r.id=p.recording_id"
                }))?,
            });
        }
        snapshot.commit().map_err(sql_error)?;
        Ok(result)
    }

    pub fn import_backup(&self, input: &Value) -> LibraryMutation {
        let parsed;
        let input = match input.as_str() {
            Some(raw) => {
                let Ok(value) = serde_json::from_str::<Value>(raw) else {
                    return failure(
                        "INVALID_JSON",
                        "Файл повреждён или не является корректным JSON.",
                    );
                };
                parsed = value;
                &parsed
            }
            None => input,
        };
        if !input.is_object() && !input.is_array() {
            return failure(
                "INVALID_FORMAT",
                "Некорректная структура файла резервной копии.",
            );
        }
        match self.import_data(input) {
            Ok(Some(stats)) => {
                LibraryMutation::new(json!({"success":true,"stats":stats}), true, true)
            }
            Ok(None) => failure(
                "EMPTY_BACKUP",
                "В выбранном файле нет данных для восстановления.",
            ),
            Err(error) => failure("IMPORT_FAILED", &error.to_string()),
        }
    }

    fn import_data(&self, input: &Value) -> io::Result<Option<Value>> {
        let root = input
            .get("data")
            .filter(|root| root.is_object() || root.is_array())
            .unwrap_or(input);
        let layout = policy(json!({"op":"backup","action":"layout"}))?;
        let groups = layout["groups"]
            .as_array()
            .ok_or_else(|| io::Error::other("Missing backup layout"))?;
        let read_rows = |keys: &[Value]| -> &[Value] {
            [root, input]
                .into_iter()
                .find_map(|source| {
                    keys.iter()
                        .filter_map(Value::as_str)
                        .find_map(|key| source[key].as_array())
                })
                .map_or(&[], Vec::as_slice)
        };
        let sections: Vec<_> = groups
            .iter()
            .filter_map(|group| Some((group[0].as_str()?, read_rows(group[1].as_array()?))))
            .collect();
        if sections.iter().all(|(_, rows)| rows.is_empty()) {
            return Ok(None);
        }
        self.before_import().map_err(|_| io::Error::other(
            "Не удалось создать копию перед импортом. Проверьте место на диске и права записи. Медиатека не изменена.",
        ))?;
        let timestamp = self.timestamp()?;
        let transaction = self.write_transaction()?;
        let auxiliary = &layout["auxiliary"];
        let key = |field: &str| auxiliary[field].as_str().unwrap_or_default();
        if let Some(exclusions) = root[key("policy")].as_array() {
            let plan =
                policy(json!({"op":"backup","action":"replace_policy","count":exclusions.len()}))?;
            self.apply(&plan["before"])?;
            self.import_rows("policy", exclusions, &timestamp)?;
            self.apply(&plan["after"])?;
        }
        let mut stats = Map::new();
        for (section, rows) in sections {
            stats.insert(
                section.to_owned(),
                json!(self.import_rows(section, rows, &timestamp)?),
            );
        }
        self.import_recording_aliases(&root[key("aliases")])?;
        self.import_rows("history", read_rows(&[json!(key("history"))]), &timestamp)?;
        transaction.commit().map_err(sql_error)?;
        Ok(Some(Value::Object(stats)))
    }

    fn import_rows(&self, section: &str, data: &[Value], timestamp: &str) -> io::Result<usize> {
        let mut count = 0;
        for rows in data.chunks(256) {
            let mut plan = policy(
                json!({"op":"backup","action":"rows","section":section,"rows":rows,"timestamp":timestamp}),
            )?;
            let urls = plan["urls"].take();
            let statements = plan["statements"]
                .as_array_mut()
                .ok_or_else(|| io::Error::other("Invalid backup statements"))?;
            for statement in statements.iter_mut() {
                for index in urls
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_u64)
                {
                    let value = &mut statement["params"][index as usize];
                    if let Some(url) = value.as_str() {
                        *value = json!(clean_url(url));
                    }
                }
                self.apply(statement)?;
            }
            count += statements.len();
        }
        Ok(count)
    }

    fn import_recording_aliases(&self, rows: &Value) -> io::Result<()> {
        let Some(rows) = rows.as_array().filter(|rows| rows.len() <= 100_000) else {
            return Ok(());
        };
        let mut positions = HashMap::new();
        let mut groups = Vec::<(&str, Vec<Value>)>::new();
        for row in rows {
            let Some(provider) = row["provider"]
                .as_str()
                .filter(|provider| matches!(*provider, "youtube" | "soundcloud" | "deezer"))
            else {
                continue;
            };
            let Some(provider_id) = row["provider_id"]
                .as_str()
                .filter(|id| !id.is_empty() && id.encode_utf16().count() <= 256)
            else {
                continue;
            };
            let Some(recording) = row["recording_id"]
                .as_str()
                .filter(|id| id.encode_utf16().count() <= 1024)
            else {
                continue;
            };
            if !row["title"].is_string()
                || !row["artist"].is_string()
                || !row["duration"].is_number()
            {
                continue;
            }
            let prefix = match provider {
                "youtube" => "yt_",
                "soundcloud" => "sc_",
                _ => "",
            };
            let fallback = format!("{prefix}{provider_id}");
            let legacy_id = row["legacy_id"]
                .as_str()
                .filter(|id| id.encode_utf16().count() <= 256)
                .unwrap_or(&fallback);
            let track = json!({"id":legacy_id,"source":provider,"title":row["title"],"artist":row["artist"],"duration":row["duration"]});
            if provider_ref(&track, legacy_id).1 == provider_id {
                let position = *positions.entry(recording).or_insert_with(|| {
                    groups.push((recording, Vec::new()));
                    groups.len() - 1
                });
                groups[position].1.push(track);
            }
        }
        for (root, tracks) in groups {
            let Some((original_index, original)) = tracks.iter().enumerate().find(|(_, track)| {
                let id = value_id(&track["id"]);
                let (provider, id) = provider_ref(track, &id);
                recording_key(provider, id) == root
            }) else {
                continue;
            };
            self.register_recording(
                original["id"].as_str().unwrap_or_default(),
                original,
                original["title"].as_str().unwrap_or_default(),
                original["artist"].as_str().unwrap_or_default(),
                original["duration"].as_f64().unwrap_or_default(),
            )?;
            for (index, candidate) in tracks.iter().enumerate() {
                if index != original_index {
                    self.link_recordings_in_transaction(original, candidate)?;
                }
            }
        }
        Ok(())
    }

    fn timestamp(&self) -> io::Result<String> {
        self.connection
            .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
                row.get(0)
            })
            .map_err(sql_error)
    }
}

fn failure(code: &str, message: &str) -> LibraryMutation {
    LibraryMutation::new(
        json!({"success":false,"error":code,"message":message}),
        false,
        false,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_roundtrip_preserves_native_mutations_and_rejects_bad_aliases() {
        let original = Library::open(None).unwrap();
        assert_eq!(original.export_backup().unwrap()["error"], "EMPTY_DATABASE");
        let track = json!({"deezer_id":"yt_one","title":"Track","artist":"Artist","duration":180});
        assert_eq!(
            original
                .write_local("db:toggleLikeTrack", &[track.clone()])
                .unwrap()
                .unwrap()
                .value,
            json!({"liked":true})
        );
        let canonical = json!({"id":"yt_one","title":"Track (Official Audio)","artist":"Artist","duration":180});
        let alternate =
            json!({"id":"sc_two","title":"Ｔｒａｃｋ","artist":"Artist","duration":181});
        let different =
            json!({"id":"sc_demo","title":"Track (Demo)","artist":"Artist","duration":180});
        assert!(original.link_recordings(&canonical, &alternate).unwrap());
        assert!(!original.link_recordings(&canonical, &different).unwrap());
        let playlist = original
            .write_local("db:createPlaylist", &[json!("Плейлист")])
            .unwrap()
            .unwrap()
            .value;
        original
            .write_local("db:addTrackToPlaylist", &[playlist["id"].clone(), track])
            .unwrap();
        original
            .set_taste_excluded(&json!({"scope":"playlist","id":playlist["id"],"excluded":true}))
            .unwrap();

        let mut backup = original.export_backup().unwrap()["payload"].clone();
        backup["data"]["recording_aliases"].as_array_mut().unwrap().push(json!({
            "provider":"soundcloud","provider_id":"demo","legacy_id":"sc_demo","recording_id":"rec:youtube:one",
            "title":"Track (Demo)","artist":"Artist","duration":180
        }));
        let restored = Library::open(None).unwrap();
        assert_eq!(restored.import_backup(&backup).value["success"], true);
        assert!(restored.has_like("sc_two").unwrap());
        assert!(!restored.has_like("sc_demo").unwrap());
        assert_eq!(
            restored
                .playlist_tracks(playlist["id"].as_str().unwrap())
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            restored.taste_policy().unwrap()["exclusions"][0]["id"],
            playlist["id"]
        );
        let previous = restored.export_backup().unwrap()["payload"]["data"].clone();
        let mut invalid = backup;
        invalid["data"]["liked_tracks"][0]["deezer_id"] = json!("yt_must_rollback");
        invalid["data"]["playlist_tracks"]
            .as_array_mut()
            .unwrap()
            .push(Value::Null);
        assert_eq!(
            restored.import_backup(&invalid).value["error"],
            "IMPORT_FAILED"
        );
        assert_eq!(
            restored.export_backup().unwrap()["payload"]["data"],
            previous
        );
    }
}
