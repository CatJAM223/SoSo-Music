use super::{sql, trim, Statement};
use serde_json::{json, Value};

const GROUPS: &[(&str, &[&str])] = &[
    ("tracks", &["liked_tracks", "liked"]),
    ("albums", &["saved_albums", "albums"]),
    ("artists", &["followed_artists", "artists"]),
    ("playlists", &["playlists"]),
    ("playlistTracks", &["playlist_tracks"]),
];

pub(super) fn command(input: &Value) -> Option<Value> {
    match input["action"].as_str()? {
        "layout" => Some(json!({
            "groups": GROUPS,
            "auxiliary": {"history": "search_history", "policy": "taste_exclusions", "aliases": "recording_aliases"},
        })),
        "rows" => {
            let section = input["section"].as_str()?;
            let timestamp = input["timestamp"].as_str()?;
            let rows = input["rows"].as_array()?;
            Some(match statements(section, rows, timestamp) {
                Ok((statements, urls)) => json!({ "statements": statements, "urls": urls }),
                Err(error) => json!({ "error": error }),
            })
        }
        "export" => Some(export_metadata(
            &input["counts"],
            input["timestamp"].as_str()?,
        )),
        "replace_policy" => {
            let rows = input["count"].as_u64()?;
            Some(if rows > 10_000 {
                json!({ "error": "Too many taste exclusions" })
            } else {
                json!({
                    "before": sql("DELETE FROM taste_exclusions", vec![]),
                    "after": sql("UPDATE taste_policy_revision SET revision=revision+1 WHERE id=1", vec![]),
                })
            })
        }
        _ => None,
    }
}

fn export_metadata(counts: &Value, timestamp: &str) -> Value {
    if ["tracks", "albums", "artists", "playlists"]
        .iter()
        .all(|field| counts[field].as_u64() == Some(0))
    {
        json!({
            "success": false, "error": "EMPTY_DATABASE",
            "message": "База данных пуста. Нечего экспортировать.",
        })
    } else {
        json!({
            "success": true, "stats": counts,
            "payload": { "version": 1, "app": "SoSo Music", "exported_at": timestamp },
        })
    }
}

fn present(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(_) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

fn choose<'a>(values: &[&'a Value]) -> &'a Value {
    values
        .iter()
        .copied()
        .find(|value| present(value))
        .unwrap_or(&Value::Null)
}

fn string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => {
            if number.is_f64()
                && number
                    .as_f64()
                    .is_some_and(|number| number.fract() == 0.0 && number.abs() < 1e21)
            {
                format!("{:.0}", number.as_f64().unwrap())
            } else {
                number.to_string()
            }
        }
        Value::Bool(value) => value.to_string(),
        Value::Null => String::new(),
        Value::Object(_) => String::from("[object Object]"),
        Value::Array(values) => values.iter().map(string).collect::<Vec<_>>().join(","),
    }
}

fn fallback(value: &Value, default: &str) -> Value {
    if present(value) {
        value.clone()
    } else {
        json!(default)
    }
}

fn number(value: &Value, fallback: f64) -> Value {
    let number = match value {
        Value::Number(_) => value.as_f64(),
        Value::Bool(value) => Some(if *value { 1.0 } else { 0.0 }),
        _ => {
            let input = string(value);
            let input = trim(&input);
            if let Some((digits, radix)) = [
                ("0x", 16),
                ("0X", 16),
                ("0o", 8),
                ("0O", 8),
                ("0b", 2),
                ("0B", 2),
            ]
            .into_iter()
            .find_map(|(prefix, radix)| input.strip_prefix(prefix).map(|digits| (digits, radix)))
            {
                u64::from_str_radix(digits, radix)
                    .ok()
                    .map(|number| number as f64)
            } else {
                input.parse::<f64>().ok()
            }
        }
    };
    json!(number
        .filter(|number| number.is_finite() && *number != 0.0)
        .unwrap_or(fallback))
}

fn nested<'a>(value: &'a Value, field: &str) -> &'a Value {
    if value.is_object() || value.is_array() {
        &value[field]
    } else {
        value
    }
}

fn clip(value: &str, units: usize) -> String {
    let mut remaining = units;
    value
        .chars()
        .take_while(|character| {
            if character.len_utf16() > remaining {
                return false;
            }
            remaining -= character.len_utf16();
            true
        })
        .collect()
}

fn statements(
    section: &str,
    rows: &[Value],
    timestamp: &str,
) -> Result<(Vec<Statement>, &'static [usize]), &'static str> {
    let row: fn(&Value, &str) -> Option<Statement> = match section {
        "tracks" => liked,
        "albums" => album,
        "artists" => artist,
        "playlists" => playlist,
        "playlistTracks" => playlist_track,
        "history" => history,
        "policy" => exclusion,
        _ => return Err("Invalid backup section"),
    };
    let mut statements = Vec::new();
    for data in rows {
        if data.is_null() || (section == "policy" && !data.is_object()) {
            return Err(if section == "policy" {
                "Invalid taste exclusion backup"
            } else {
                "Invalid backup record"
            });
        }
        match row(data, timestamp) {
            Some(statement) => statements.push(statement),
            None if section == "policy" => return Err("Invalid taste exclusion backup"),
            _ => {}
        }
    }
    let urls: &[_] = match section {
        "tracks" => &[4, 5],
        "albums" => &[4],
        "artists" => &[2],
        "playlistTracks" => &[5, 6],
        _ => &[],
    };
    Ok((statements, urls))
}

fn liked(data: &Value, now: &str) -> Option<Statement> {
    let id = string(choose(&[&data["deezer_id"], &data["id"]]));
    if id.is_empty() {
        return None;
    }
    Some(sql("INSERT OR REPLACE INTO liked_tracks (deezer_id, title, artist, album, cover_url, preview_url, duration, liked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", vec![
        json!(id), fallback(&data["title"], "Unknown Title"), fallback(nested(&data["artist"], "name"), "Unknown Artist"),
        fallback(nested(&data["album"], "title"), ""), fallback(choose(&[&data["cover_url"], &data["cover"], &data["album"]["cover_medium"]]), ""),
        fallback(choose(&[&data["preview_url"], &data["preview"]]), ""), number(&data["duration"], 180.0), fallback(&data["liked_at"], now),
    ]))
}

fn album(data: &Value, now: &str) -> Option<Statement> {
    let id = string(choose(&[&data["album_id"], &data["id"]]));
    if id.is_empty() {
        return None;
    }
    let artist_id = if data["artist"].is_object()
        || data["artist"].is_array()
        || data.get("artist").is_some_and(Value::is_null)
    {
        &data["artist"]["id"]
    } else {
        &data["artist_id"]
    };
    Some(sql("INSERT OR REPLACE INTO saved_albums (album_id, title, artist_name, artist_id, cover_url, release_date, record_type, track_count, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", vec![
        json!(id), fallback(&data["title"], "Unknown Album"), fallback(choose(&[&data["artist_name"], nested(&data["artist"], "name")]), "Unknown Artist"),
        json!(string(choose(&[artist_id]))), fallback(choose(&[&data["cover_url"], &data["cover"], &data["cover_big"], &data["cover_medium"]]), ""),
        fallback(&data["release_date"], ""), fallback(&data["record_type"], "album"), number(&data["track_count"], 0.0), fallback(&data["saved_at"], now),
    ]))
}

fn artist(data: &Value, now: &str) -> Option<Statement> {
    let id = string(choose(&[&data["id"]]));
    if id.is_empty() {
        return None;
    }
    Some(sql("INSERT OR REPLACE INTO followed_artists (id, name, picture_url, followed_at) VALUES (?, ?, ?, ?)", vec![
        json!(id), json!(string(&fallback(&data["name"], "Unknown Artist"))),
        fallback(choose(&[&data["picture_url"], &data["picture"]]), ""), fallback(&data["followed_at"], now),
    ]))
}

fn playlist(data: &Value, now: &str) -> Option<Statement> {
    let id = string(choose(&[&data["id"]]));
    if id.is_empty() {
        return None;
    }
    let cover = data["cover_url"]
        .as_str()
        .filter(|cover| {
            cover.encode_utf16().count() <= 750_000
                && [
                    "data:image/jpeg;base64,",
                    "data:image/png;base64,",
                    "data:image/webp;base64,",
                ]
                .iter()
                .any(|prefix| cover.starts_with(prefix))
        })
        .unwrap_or_default();
    Some(sql("INSERT OR REPLACE INTO playlists (id, name, description, cover_url, created_at) VALUES (?, ?, ?, ?, ?)", vec![
        json!(id), json!(trim(&string(&fallback(&data["name"], "Без названия")))),
        json!(trim(&string(choose(&[&data["description"]])))), json!(cover), fallback(&data["created_at"], now),
    ]))
}

fn playlist_track(data: &Value, now: &str) -> Option<Statement> {
    let playlist = string(choose(&[&data["playlist_id"]]));
    let track = string(choose(&[
        &data["track_deezer_id"],
        &data["deezer_id"],
        &data["id"],
    ]));
    if playlist.is_empty() || track.is_empty() {
        return None;
    }
    Some(sql("INSERT OR REPLACE INTO playlist_tracks (playlist_id, track_deezer_id, title, artist, album, cover_url, preview_url, duration, position, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", vec![
        json!(playlist), json!(track), fallback(&data["title"], "Unknown Title"), fallback(nested(&data["artist"], "name"), "Unknown Artist"),
        fallback(nested(&data["album"], "title"), ""), fallback(choose(&[&data["cover_url"], &data["cover"]]), ""),
        fallback(choose(&[&data["preview_url"], &data["preview"]]), ""), number(&data["duration"], 180.0),
        number(&data["position"], 0.0), fallback(&data["added_at"], now),
    ]))
}

fn history(data: &Value, _: &str) -> Option<Statement> {
    let query = string(choose(&[&data["query"]]));
    let query = trim(&query);
    (!query.is_empty()).then(|| sql("INSERT INTO search_history (query, searched_at) VALUES (?, datetime('now')) ON CONFLICT(query) DO NOTHING", vec![json!(query)]))
}

fn exclusion(data: &Value, _: &str) -> Option<Statement> {
    let scope = data["scope"].as_str()?;
    let id = data["id"].as_str()?;
    if !matches!(scope, "track" | "playlist")
        || id.encode_utf16().count() > 256
        || id.chars().any(|character| character <= '\u{1f}')
    {
        return None;
    }
    let id = trim(id);
    if id.is_empty() {
        return None;
    }
    let id = if scope == "track" {
        id.strip_prefix("dz_").unwrap_or(id)
    } else {
        id
    };
    Some(sql(
        "INSERT OR REPLACE INTO taste_exclusions(scope,id,label) VALUES(?,?,?)",
        vec![
            json!(scope),
            json!(id),
            json!(clip(&string(choose(&[&data["label"]])), 500)),
        ],
    ))
}
