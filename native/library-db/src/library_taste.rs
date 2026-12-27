use super::{sql_error, Library};
use rusqlite::{types::ValueRef, OptionalExtension};
use serde_json::{json, Value};
use soso_compute_core::library_taste::{self, Tags, Track};
use std::{collections::hash_map::Entry, collections::HashMap, io};

struct Candidate {
    id: String,
    artist: String,
    title: String,
    liked: bool,
    key: String,
    artist_key: String,
}

impl Library {
    pub fn library_taste_summary(&self) -> io::Result<Value> {
        // The sidecar reads a snapshot while the main process can commit new tags or library edits.
        let snapshot = self.connection.unchecked_transaction().map_err(sql_error)?;
        let auto_analyze = self
            .connection
            .query_row(
                "SELECT auto_analyze FROM library_taste_preferences WHERE id=1",
                [],
                |row| Ok(row.get_ref(0)? == ValueRef::Integer(1)),
            )
            .optional()
            .map_err(sql_error)?
            .unwrap_or(false);
        let tracks = self.library_taste_tracks()?;
        snapshot.commit().map_err(sql_error)?;
        serde_json::to_value(library_taste::summarize(&tracks, auto_analyze))
            .map_err(io::Error::other)
    }

    pub fn library_taste_candidates(&self) -> io::Result<Value> {
        Ok(Value::Array(
            self.taste_candidates()?
                .into_iter()
                .map(|track| {
                    json!({"id":track.id,"artist":track.artist,"title":track.title,"liked":track.liked})
                })
                .collect(),
        ))
    }

    fn library_taste_tracks(&self) -> io::Result<Vec<Track>> {
        let candidates = self.taste_candidates()?;
        let mut tags = self
            .connection
            .prepare("SELECT genres, updated_at FROM library_genre_tags WHERE cache_key=?")
            .map_err(sql_error)?;
        candidates
            .into_iter()
            .map(|candidate| {
                let cached = tags
                    .query_row([candidate.key], |row| {
                        let genres = match row.get_ref(0)? {
                            ValueRef::Text(text) => serde_json::from_slice(text).ok(),
                            _ => None,
                        };
                        let updated_at = timestamp(row.get_ref(1)?);
                        Ok(genres.map(|genres| Tags { genres, updated_at }))
                    })
                    .optional()
                    .map_err(sql_error)?
                    .flatten();
                Ok(Track {
                    artist: candidate.artist_key,
                    liked: candidate.liked,
                    tags: cached,
                })
            })
            .collect()
    }

    fn taste_candidates(&self) -> io::Result<Vec<Candidate>> {
        let mut candidates = self
            .connection
            .prepare(library_taste::TRACKS_SQL)
            .map_err(sql_error)?;
        let mut rows = candidates.query([]).map_err(sql_error)?;
        let mut positions: HashMap<String, usize> = HashMap::new();
        let mut tracks = Vec::new();
        while let Some(row) = rows.next().map_err(sql_error)? {
            let artist: String = row.get("artist").map_err(sql_error)?;
            let title: String = row.get("title").map_err(sql_error)?;
            if !library_taste::has_track_metadata(&artist, &title) {
                continue;
            }
            let liked = row.get::<_, i64>("liked").map_err(sql_error)? == 1;
            let (key, artist_key) = library_taste::track_key(&artist, &title);
            let slot = match positions.entry(key.clone()) {
                Entry::Occupied(existing) if liked => *existing.get(),
                Entry::Occupied(_) => continue,
                Entry::Vacant(slot) => {
                    slot.insert(tracks.len());
                    tracks.len()
                }
            };
            let track = Candidate {
                id: row.get("id").map_err(sql_error)?,
                artist,
                title,
                liked,
                key,
                artist_key,
            };
            if slot == tracks.len() {
                tracks.push(track);
            } else {
                tracks[slot] = track;
            }
        }
        Ok(tracks)
    }
}

fn timestamp(value: ValueRef<'_>) -> Option<f64> {
    let value = match value {
        ValueRef::Integer(value) => value as f64,
        ValueRef::Real(value) => value,
        ValueRef::Text(value) => {
            let text = std::str::from_utf8(value).ok()?.trim();
            if text.is_empty() {
                0.0
            } else {
                text.parse().ok()?
            }
        }
        _ => return None,
    };
    value.is_finite().then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn summarizes_committed_library_with_existing_keys_and_exclusions() {
        let library = Library::open(None).unwrap();
        library.run("INSERT INTO playlists(id,name) VALUES ('keep','Keep'),('ignore','Ignore');
            INSERT INTO liked_tracks (deezer_id,title,artist) VALUES
                ('yt_one','Кино — Группа крови (Official Audio)','КИНО'),
                ('disliked','Disliked','Artist'),('dz_12','Excluded track','Artist'),
                ('empty','Empty','Artist'),('bad','Broken tags','Artist'),('blank',' ', 'Artist');
            INSERT INTO playlist_tracks (playlist_id,track_deezer_id,title,artist,position) VALUES
                ('keep','sc_one','Группа крови','кино',1),('keep','sc_two','Song','Another',2),
                ('ignore','sc_three','Excluded playlist','Artist',1);
            INSERT INTO disliked_tracks (track_id,title,artist) VALUES ('disliked','Disliked','Artist');
            INSERT INTO taste_exclusions (scope,id,label) VALUES ('track','12',''),('playlist','ignore','');
            INSERT INTO library_taste_preferences VALUES (1,1);
            INSERT INTO library_genre_tags VALUES
                ('[\"кино\",\"группа крови\"]','[\"rock\",\"rock\"]',10),
                ('[\"another\",\"song\"]','[\"jazz\"]',11),
                ('[\"artist\",\"empty\"]','[]',12),
                ('[\"artist\",\"broken tags\"]','[7]',13)", &Value::Null).unwrap();
        assert_eq!(
            library.library_taste_summary().unwrap(),
            json!({
                "totalTracks":4, "known":3, "matched":2, "updatedAt":12.0, "autoAnalyze":true,
                "genres":[{"name":"rock","tracks":1,"share":0.8},{"name":"jazz","tracks":1,"share":0.2}]
            })
        );
        library
            .run(
                "DELETE FROM liked_tracks WHERE deezer_id='yt_one'",
                &Value::Null,
            )
            .unwrap();
        let report = library.library_taste_summary().unwrap();
        assert_eq!(report["totalTracks"], 4);
        assert_eq!(report["genres"][0]["share"], 0.5);
        assert_eq!(report["genres"][1]["share"], 0.5);
        let candidates = library.library_taste_candidates().unwrap();
        assert!(candidates.as_array().unwrap().contains(
            &json!({"id":"sc_one","artist":"кино","title":"Группа крови","liked":false})
        ));
    }
}
