use crate::dispatch_packet;
use serde::Serialize;
use serde_json::{json, Value};

#[path = "library_backup.rs"]
mod backup;
#[path = "library_history.rs"]
mod history;
#[path = "library_stats.rs"]
mod stats;
#[path = "library_taste.rs"]
pub mod taste;

pub const LIBRARY_SCHEMA: &str = include_str!("library_schema.sql");

#[derive(Serialize)]
struct Statement {
    sql: String,
    params: Vec<Value>,
}

fn sql(text: impl Into<String>, params: Vec<Value>) -> Statement {
    Statement {
        sql: text.into(),
        params,
    }
}

struct Layout {
    table: &'static str,
    pk: &'static str,
    date: &'static str,
    title: &'static str,
    search: &'static [&'static str],
    select: &'static str,
}

fn layout(kind: &str) -> Option<Layout> {
    let (table, pk, date, title, search, select): (_, _, _, _, &[_], _) = match kind {
        "tracks" => ("liked_tracks", "deezer_id", "liked_at", "title", &["title", "artist", "album"], "*"),
        "playlists" => ("playlists", "id", "created_at", "name", &["name", "description"],
            "*, (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = playlists.id) AS track_count"),
        "albums" => ("saved_albums", "album_id", "saved_at", "title", &["title", "artist_name"], "*, album_id AS id"),
        "artists" => ("followed_artists", "id", "followed_at", "name", &["name"], "*"),
        _ => return None,
    };
    Some(Layout {
        table,
        pk,
        date,
        title,
        search,
        select,
    })
}

// ECMAScript whitespace around user queries and collection names.
fn trim(value: &str) -> &str {
    value.trim_matches(|c| {
        matches!(c, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' |
        '\u{3000}' | '\u{feff}')
    })
}

fn bounded_integer(value: &Value, default: usize, minimum: usize, maximum: usize) -> Option<usize> {
    if value.is_null() {
        return Some(default);
    }
    let value = value.as_f64()?;
    (value.fract() == 0.0 && (minimum as f64..=maximum as f64).contains(&value))
        .then_some(value as usize)
}

fn library_page(input: &Value, output: &str) -> Result<Value, &'static str> {
    if !input.is_object() {
        return Err("Invalid library request");
    }
    let kind = input["kind"].as_str().ok_or("Invalid library kind")?;
    let layout = layout(kind).ok_or("Invalid library kind")?;
    let sort = match &input["sort"] {
        Value::Null => "recent",
        Value::String(sort) if matches!(sort.as_str(), "recent" | "oldest" | "title") => sort,
        _ => return Err("Invalid library sort"),
    };
    let search = match input.get("query") {
        None => String::new(),
        Some(Value::String(query)) if query.encode_utf16().count() <= 512 => {
            trim(query).to_lowercase()
        }
        _ => return Err("Invalid library query"),
    };
    let offset =
        bounded_integer(&input["offset"], 0, 0, 10_000_000).ok_or("Invalid library offset")?;
    let limit = bounded_integer(&input["limit"], 100, 1, 200).ok_or("Invalid library limit")?;
    let request =
        json!({ "kind": kind, "query": search, "sort": sort, "offset": offset, "limit": limit });

    let Layout {
        table,
        pk,
        date,
        title,
        search: fields,
        select,
    } = layout;
    let fold = if kind == "playlists" {
        "soso_playlist_fold"
    } else {
        "soso_fold"
    };
    // INSTR treats %, _, quotes and backslashes as literal search text.
    let (condition, params) = if search.is_empty() {
        (String::new(), Vec::new())
    } else {
        let clauses: Vec<_> = fields
            .iter()
            .map(|column| format!("INSTR({fold}({column}), ?) > 0"))
            .collect();
        (
            format!(" WHERE ({})", clauses.join(" OR ")),
            vec![json!(search); fields.len()],
        )
    };
    let sort = match sort {
        "title" => format!("{fold}({title}) ASC"),
        "oldest" => format!("{date} ASC"),
        _ => format!("{date} DESC"),
    };
    let select = if output == "compact" {
        "deezer_id,title,artist,album,album_id,cover_url,preview_url,duration"
    } else {
        select
    };
    let query =
        format!("SELECT {select} FROM {table}{condition} ORDER BY {sort}, {pk} COLLATE BINARY ASC");
    if output == "page" {
        let count = sql(
            format!("SELECT COUNT(*) AS n FROM {table}{condition}"),
            params.clone(),
        );
        let mut params = params;
        params.extend([json!(limit), json!(offset)]);
        Ok(
            json!({ "request": request, "count": count, "rows": sql(query + " LIMIT ? OFFSET ?", params) }),
        )
    } else {
        Ok(json!({ "request": request, "rows": sql(query, params) }))
    }
}

pub fn library_migrations(
    version: i64,
    liked_has_album_id: bool,
    playlist_has_cover: bool,
    disliked_has_details: bool,
    sessions_have_counted: bool,
    sessions_have_taste_neutral: bool,
) -> Vec<&'static str> {
    let mut statements = Vec::new();
    // Historical sessions already contributed one play to track_scrobbles.
    if !sessions_have_counted {
        statements
            .push("ALTER TABLE playback_sessions ADD COLUMN counted INTEGER NOT NULL DEFAULT 1;");
    }
    if !sessions_have_taste_neutral {
        statements.push(
            "ALTER TABLE playback_sessions ADD COLUMN taste_neutral INTEGER NOT NULL DEFAULT 0;",
        );
    }
    if !liked_has_album_id {
        statements.push("ALTER TABLE liked_tracks ADD COLUMN album_id TEXT;");
    }
    if !disliked_has_details {
        statements.push("ALTER TABLE disliked_tracks ADD COLUMN details TEXT;");
    }
    statements.push(
        "INSERT INTO listening_daily_time (day, played_seconds)
           SELECT date(started_at, 'localtime'), SUM(played_seconds) FROM playback_sessions
           WHERE NOT EXISTS (SELECT 1 FROM listening_daily_time)
           GROUP BY date(started_at, 'localtime')",
    );
    if version < 1 {
        statements.extend([
            "CREATE INDEX IF NOT EXISTS idx_playlist_tracks_pos ON playlist_tracks(playlist_id, position);",
            "CREATE INDEX IF NOT EXISTS idx_playlist_tracks_track ON playlist_tracks(track_deezer_id);",
            "CREATE INDEX IF NOT EXISTS idx_liked_tracks_liked_at ON liked_tracks(liked_at);",
            "CREATE INDEX IF NOT EXISTS idx_scrobbles_played ON track_scrobbles(last_played_at);",
        ]);
    }
    if version < 2 && !playlist_has_cover {
        statements.push("ALTER TABLE playlists ADD COLUMN cover_url TEXT;");
    }
    if version < 3 {
        statements.push("PRAGMA user_version = 3;");
    }
    statements
}

fn text<'a>(input: &'a Value, key: &str, fallback: &'a str) -> &'a str {
    input[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback)
}

fn number(input: &Value, key: &str, fallback: f64) -> f64 {
    input[key]
        .as_f64()
        .filter(|&value| value != 0.0)
        .unwrap_or(fallback)
}

fn collection(input: &Value) -> Option<Value> {
    let id = || input["id"].clone();
    let data = &input["data"];
    let statement = match input["action"].as_str()? {
        "stats" => sql("SELECT (SELECT COUNT(*) FROM liked_tracks) AS tracks, (SELECT COUNT(*) FROM playlists) AS playlists, (SELECT COUNT(*) FROM saved_albums) AS albums, (SELECT COUNT(*) FROM followed_artists) AS artists, (SELECT COALESCE(SUM(CASE WHEN duration IS NULL OR duration = 0 THEN 180 ELSE duration END),0) FROM liked_tracks) AS durationSeconds", vec![]),
        "album_ids" => sql("SELECT album_id FROM saved_albums", vec![]),
        "artist_membership" => sql("SELECT id,name FROM followed_artists", vec![]),
        "liked_ids" => sql("SELECT deezer_id AS id FROM liked_tracks UNION SELECT p.legacy_id AS id FROM liked_tracks l JOIN provider_tracks own ON own.legacy_id=l.deezer_id JOIN provider_tracks p ON p.recording_id=own.recording_id", vec![]),
        "liked_tracks" => sql("SELECT deezer_id, title, artist, album, album_id, cover_url, preview_url, duration, liked_at FROM liked_tracks ORDER BY liked_at DESC", vec![]),
        "has_like" | "toggle_like" if input["action"] == "has_like" || input["exists"] == true => {
            let aliases = input["aliases"].as_array()?;
            let placeholders = vec!["?"; aliases.len()].join(",");
            if input["action"] == "has_like" {
                sql(format!("SELECT deezer_id FROM liked_tracks WHERE deezer_id IN ({placeholders})"), aliases.clone())
            } else {
                return Some(json!({
                    "statement": sql(format!("DELETE FROM liked_tracks WHERE deezer_id IN ({placeholders})"), aliases.clone()),
                    "active": false
                }));
            }
        }
        "toggle_like" => return Some(json!({"active": true, "statement": sql("INSERT OR REPLACE INTO liked_tracks (deezer_id, title, artist, album, album_id, cover_url, preview_url, duration, liked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))", vec![
            id(), json!(text(data, "title", "Unknown Title")), json!(text(data, "artist", "Unknown Artist")),
            json!(text(data, "album", "")), json!(text(data, "album_id", "")), json!(text(data, "cover_url", "")),
            json!(text(data, "preview_url", "")), json!(number(data, "duration", 180.0)),
        ])})),
        "saved_albums" => sql("SELECT album_id as id, album_id, title, artist_name, artist_id, cover_url, release_date, record_type, track_count, saved_at FROM saved_albums ORDER BY saved_at DESC", vec![]),
        "has_album" => sql("SELECT album_id FROM saved_albums WHERE album_id = ?", vec![id()]),
        "toggle_album" => {
            if input["exists"] == true {
                return Some(json!({"active": false, "statement": sql("DELETE FROM saved_albums WHERE album_id = ?", vec![id()])}));
            }
            let artist = data["artist"].as_str().unwrap_or_else(|| text(&data["artist"], "name", ""));
            let artist = text(data, "artist_name", artist);
            let cover = ["cover_url", "cover_xl", "cover_big", "cover_medium", "cover"]
                .into_iter().map(|key| text(data, key, "")).find(|cover| !cover.is_empty()).unwrap_or_default();
            return Some(json!({"active": true, "statement": sql("INSERT OR REPLACE INTO saved_albums (album_id, title, artist_name, artist_id, cover_url, release_date, record_type, track_count, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))", vec![
                id(), json!(text(data, "title", "Unknown Album")), json!(if artist.is_empty() { "Unknown Artist" } else { artist }),
                json!(text(data, "artist_id", "")), json!(cover), json!(text(data, "release_date", "")),
                json!(text(data, "record_type", "album")), json!(number(data, "track_count", 0.0)),
            ])}));
        }
        "followed_artists" => sql("SELECT id, name, picture_url, followed_at FROM followed_artists ORDER BY followed_at DESC", vec![]),
        "has_artist" => sql("SELECT 1 FROM followed_artists WHERE id = ?", vec![id()]),
        "toggle_artist" => {
            let active = input["exists"] != true;
            let statement = if active {
                sql("INSERT OR REPLACE INTO followed_artists (id, name, picture_url, followed_at) VALUES (?, ?, ?, datetime('now'))",
                    vec![id(), json!(text(data, "name", "Unknown Artist")), json!(text(data, "picture_url", ""))])
            } else {
                sql("DELETE FROM followed_artists WHERE id = ?", vec![id()])
            };
            return Some(json!({ "active": active, "statement": statement }));
        }
        "playlists" => {
            let mut query = String::from("SELECT p.id, p.name, p.description, p.cover_url, p.created_at, COUNT(pt.track_deezer_id) as track_count FROM playlists p LEFT JOIN playlist_tracks pt ON p.id = pt.playlist_id ");
            let params = if input.get("id").is_some() {
                query.push_str("WHERE p.id = ? ");
                vec![id()]
            } else { Vec::new() };
            query.push_str("GROUP BY p.id, p.name, p.description, p.cover_url, p.created_at ORDER BY p.created_at DESC");
            sql(query, params)
        }
        "create_playlist" => {
            let name = text(data, "name", "Новый плейлист");
            let description = text(data, "description", "");
            let created_at = &data["created_at"];
            return Some(json!({
                "statement": sql("INSERT INTO playlists (id, name, description, created_at) VALUES (?, ?, ?, ?)",
                    vec![id(), json!(name), json!(description), created_at.clone()]),
                "playlist": { "id": id(), "name": name, "description": description,
                    "created_at": created_at, "updated_at": created_at, "track_count": 0 },
            }));
        }
        "update_playlist" => {
            if data["canonical_name"].as_str().is_some_and(|name| trim(name).is_empty()) {
                return Some(Value::Null);
            }
            let value = |key| data[key].as_str().map(trim).map_or(Value::Null, |value| json!(value));
            sql("UPDATE playlists SET name = COALESCE(?, name), description = COALESCE(?, description), cover_url = COALESCE(?, cover_url) WHERE id = ?",
                vec![value("name"), value("description"), data["cover_url"].clone(), id()])
        }
        "playlist_cover" => sql("UPDATE playlists SET cover_url = ? WHERE id = ?", vec![data["cover_url"].clone(), id()]),
        "delete_playlist" => return Some(json!([
            sql("DELETE FROM playlist_tracks WHERE playlist_id = ?", vec![id()]),
            sql("DELETE FROM playlists WHERE id = ?", vec![id()]),
        ])),
        "track_playlist_ids" => sql("SELECT playlist_id FROM playlist_tracks WHERE track_deezer_id = ?", vec![id()]),
        // A virtual playlist. Keep the exact excluded provider ID and use the label
        // only for older rules without a saved recording. Playlist rules are separate.
        "playlist_tracks" if id().as_str() == Some(crate::TASTE_EXCLUSIONS_PLAYLIST_ID) => sql(
            "WITH saved AS (
                SELECT track_deezer_id, MAX(NULLIF(cover_url,'')) AS cover_url, MAX(NULLIF(album,'')) AS album,
                    MAX(title) AS title, MAX(artist) AS artist, MAX(duration) AS duration
                FROM playlist_tracks WHERE track_deezer_id IN (SELECT id FROM taste_exclusions WHERE scope='track')
                GROUP BY track_deezer_id
             )
             SELECT e.rowid AS id, ? AS playlist_id, e.id AS track_deezer_id,
                COALESCE(NULLIF(r.title,''), l.title, s.title, h.title, CASE WHEN instr(e.label,' — ')>0
                    THEN substr(e.label,1,instr(e.label,' — ')-1) ELSE NULLIF(e.label,'') END,e.id) AS title,
                COALESCE(NULLIF(r.artist,''), l.artist, s.artist, h.artist, CASE WHEN instr(e.label,' — ')>0
                    THEN substr(e.label,instr(e.label,' — ')+3) ELSE '' END) AS artist,
                COALESCE(NULLIF(l.album,''),s.album,h.album,'') AS album,
                COALESCE(NULLIF(l.cover_url,''),s.cover_url,h.cover_url,'') AS cover_url,
                COALESCE(l.preview_url,'') AS preview_url, h.source AS source,
                COALESCE(NULLIF(r.duration,0),NULLIF(l.duration,0),NULLIF(s.duration,0),h.duration,0) AS duration
             FROM taste_exclusions e
             LEFT JOIN recordings r ON r.id=(SELECT recording_id FROM provider_tracks WHERE legacy_id=e.id LIMIT 1)
             LEFT JOIN liked_tracks l ON l.deezer_id=e.id
             LEFT JOIN saved s ON s.track_deezer_id=e.id
             LEFT JOIN listening_history h ON h.id=(SELECT id FROM listening_history WHERE track_id=e.id
                ORDER BY played_at DESC,id DESC LIMIT 1)
             WHERE e.scope='track' ORDER BY e.rowid DESC",
            vec![id()]),
        "playlist_tracks" if id().as_str() == Some(crate::DISLIKED_PLAYLIST_ID) => sql(
            "SELECT rowid AS id, ? AS playlist_id, track_id AS track_deezer_id, title, artist,
                COALESCE(json_extract(details, '$.album'), '') AS album,
                COALESCE(json_extract(details, '$.cover_url'), '') AS cover_url,
                '' AS preview_url,
                COALESCE(json_extract(details, '$.duration'), 180) AS duration,
                json_extract(details, '$.source') AS source, disliked_at AS added_at
             FROM disliked_tracks WHERE track_id <> '' ORDER BY disliked_at DESC, track_id ASC",
            vec![id()]),
        "playlist_tracks" => sql("SELECT playlist_id, track_deezer_id, title, artist, album, cover_url, preview_url, duration, position, added_at
            FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC, added_at ASC", vec![id()]),
        "playlist_recommendations" => sql("SELECT DISTINCT track_deezer_id, title, artist, duration FROM playlist_tracks", vec![]),
        "playlist_add_track" => sql("INSERT OR REPLACE INTO playlist_tracks (playlist_id, track_deezer_id, title, artist, album, cover_url, preview_url, duration, position, added_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position) + 1, 0) FROM playlist_tracks WHERE playlist_id = ?), datetime('now'))", vec![
            id(), data["track_id"].clone(), json!(text(data, "title", "Unknown Title")), json!(text(data, "artist", "Unknown Artist")),
            json!(text(data, "album", "")), json!(text(data, "cover_url", "")), json!(text(data, "preview_url", "")),
            json!(number(data, "duration", 180.0)), id(),
        ]),
        "playlist_remove_track" => sql("DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_deezer_id = ?", vec![id(), data["track_id"].clone()]),
        "search_history" => sql("SELECT id, query, searched_at FROM search_history ORDER BY searched_at DESC LIMIT ?", vec![data["limit"].clone()]),
        "search_add" => {
            let query = trim(data["query"].as_str()?);
            if query.is_empty() { return Some(Value::Null) }
            sql("INSERT INTO search_history (query, searched_at) VALUES (?, datetime('now')) ON CONFLICT(query) DO UPDATE SET searched_at = datetime('now')", vec![json!(query)])
        }
        "search_prune" => sql("DELETE FROM search_history WHERE id NOT IN (SELECT id FROM search_history ORDER BY searched_at DESC LIMIT 100)", vec![]),
        "search_clear" => sql("DELETE FROM search_history", vec![]),
        "search_remove" => sql("DELETE FROM search_history WHERE id = ?", vec![id()]),
        _ => return None,
    };
    serde_json::to_value(statement).ok()
}

pub fn library_command(input: &Value) -> Option<Value> {
    let result = match input["op"].as_str()? {
        "page" => library_page(&input["request"], input["output"].as_str()?)
            .unwrap_or_else(|error| json!({ "error": error })),
        "next_offset" => {
            let count = input["count"].as_u64()?;
            let end = input["offset"].as_u64()?.checked_add(count)?;
            json!((count > 0 && end < input["total"].as_u64()?).then_some(end))
        }
        "collection" => collection(input)?,
        "backup" => backup::command(input)?,
        "history" => history::command(&input["request"])?,
        "recording_identity" => json!(crate::recording_metadata_match(
            &input["wanted"],
            &input["candidate"]
        )),
        "recording_keys" => json!(input["tracks"]
            .as_array()?
            .iter()
            .map(crate::recording_identity::metadata)
            .map(
                |(title, artist, _)| (!title.is_empty() && !artist.is_empty())
                    .then_some((title, artist))
            )
            .collect::<Vec<_>>()),
        "stats_overview" => json!(stats::overview()),
        "stats_details" => json!(stats::details()),
        "stats_summary" => stats::summary(&input["overview"], &input["facts"]),
        "library_taste_artist_key" => json!(taste::artist_key(input["artist"].as_str()?)),
        "library_taste_track_key" => {
            json!(taste::track_key(input["artist"].as_str()?, input["title"].as_str()?).0)
        }
        "library_taste_title" => json!(taste::last_fm_title(
            input["title"].as_str()?,
            input["artist"].as_str()?
        )),
        _ => return None,
    };
    Some(result)
}

fn command(bytes: &[u8]) -> Option<Vec<u8>> {
    let input = serde_json::from_slice(bytes).ok()?;
    serde_json::to_vec(&library_command(&input)?).ok()
}

#[no_mangle]
pub extern "C" fn library_policy(length: usize) -> i32 {
    dispatch_packet(length, command)
}
