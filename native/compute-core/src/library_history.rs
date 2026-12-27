use super::{number, sql, text, trim, Statement};
use serde_json::{json, Value};

fn artist(track: &Value) -> &str {
    track["artist"]
        .as_str()
        .filter(|artist| !artist.is_empty())
        .unwrap_or_else(|| text(&track["artist"], "name", "Unknown Artist"))
}

fn scrobble(id: &str, track: &Value, increments: [u32; 4]) -> Statement {
    let mut params = vec![
        json!(id),
        json!(text(track, "title", "Трек")),
        json!(artist(track)),
    ];
    params.extend(increments.into_iter().map(|value| json!(value)));
    sql(
        "INSERT INTO track_scrobbles (track_id, title, artist, play_count, complete_count, skip_count, repeat_count, last_played_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(track_id) DO UPDATE SET
           play_count = play_count + excluded.play_count,
           complete_count = complete_count + excluded.complete_count,
           skip_count = skip_count + excluded.skip_count,
           repeat_count = repeat_count + excluded.repeat_count,
           last_played_at = datetime('now'), title = excluded.title, artist = excluded.artist",
        params,
    )
}

const FLAGS: [&str; 3] = ["completed", "skipped", "repeated"];
fn flags(data: &Value) -> [u32; 3] {
    FLAGS.map(|name| u32::from(data[name] == true))
}

// Each boundary is cumulative. Intersect with the unsaved suffix so that retries
// and out-of-order checkpoints never credit the same interval to two days.
fn daily_time(plan: &mut Vec<Statement>, data: &Value, mut saved: f64, seconds: f64) {
    let mut add = |day: Value, delta: f64| {
        plan.push(sql(
            "INSERT INTO listening_daily_time (day, played_seconds)
             VALUES (COALESCE(date(?), date('now', 'localtime')), ?)
             ON CONFLICT(day) DO UPDATE SET played_seconds = played_seconds + excluded.played_seconds",
            vec![day, json!(delta)],
        ));
    };
    if let Some(days) = data["dailyProgress"].as_array() {
        for item in days {
            let end = number(item, "throughSeconds", 0.0).min(seconds);
            if end > saved {
                add(item["day"].clone(), end - saved);
                saved = end;
            }
        }
    }
    if seconds > saved {
        add(Value::Null, seconds - saved);
    }
}

fn session_plan(input: &Value, id: &str) -> Option<Vec<Statement>> {
    let data = &input["data"];
    let prior = &input["previous"];
    let track = &data["track"];
    let track_id = data["track_id"].as_str().filter(|id| !id.is_empty())?;
    let seconds = data["seconds"]
        .as_f64()
        .filter(|&value| value > 0.0)?
        .min(86_400.0);
    if !prior.is_null() && prior["track_id"] != track_id {
        return None;
    }
    let seconds_before = prior["played_seconds"].as_f64().unwrap_or_default();
    let was_counted = prior["counted"].as_f64() == Some(1.0);
    let threshold = crate::playback::playback_threshold(number(track, "duration", 0.0));
    let counted = was_counted || seconds.max(seconds_before) >= threshold;
    let [completed, skipped, repeated] = flags(data);
    let neutral = u32::from(data["taste_neutral"] == true);
    let completed = completed * u32::from(counted);
    let repeated = repeated * u32::from(counted);
    let previous_flags = FLAGS.map(|name| prior[name].as_f64().unwrap_or_default());
    if !prior.is_null()
        && counted == was_counted
        && seconds <= seconds_before
        && (neutral == 0 || prior["taste_neutral"].as_f64() == Some(1.0))
        && [completed, skipped, repeated]
            .into_iter()
            .zip(previous_flags)
            .all(|(value, previous)| f64::from(value) <= previous)
    {
        return None;
    }

    let mut statements = vec![sql(
        "INSERT INTO playback_sessions (session_id, track_id, played_seconds, completed, skipped, repeated, counted, taste_neutral, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(datetime(? / 1000.0, 'unixepoch'), datetime('now')))
         ON CONFLICT(session_id) DO UPDATE SET
           counted = MAX(playback_sessions.counted, excluded.counted),
           taste_neutral = MAX(playback_sessions.taste_neutral, excluded.taste_neutral),
           played_seconds = MAX(playback_sessions.played_seconds, excluded.played_seconds),
           completed = MAX(playback_sessions.completed, excluded.completed),
           skipped = MAX(playback_sessions.skipped, excluded.skipped),
           repeated = MAX(playback_sessions.repeated, excluded.repeated)",
        vec![json!(id), json!(track_id), json!(seconds), json!(completed), json!(skipped), json!(repeated),
             json!(u32::from(counted)), json!(neutral), data["startedAtMs"].clone()],
    )];
    if prior.is_null() {
        if let Some(kind) = data["origin"]["kind"].as_str() {
            statements.push(sql(
                "INSERT OR IGNORE INTO taste_playback_origins(session_id,kind,context_id) VALUES(?,?,?)",
                vec![json!(id), json!(kind), json!(text(&data["origin"], "id", ""))],
            ));
        }
    }
    daily_time(&mut statements, data, seconds_before, seconds);
    let [was_completed, was_skipped, was_repeated] = previous_flags;
    statements.push(scrobble(
        track_id,
        track,
        [
            u32::from(counted && !was_counted),
            u32::from(completed == 1 && was_completed == 0.0),
            u32::from(skipped == 1 && was_skipped == 0.0),
            u32::from(repeated == 1 && was_repeated == 0.0),
        ],
    ));
    Some(statements)
}

pub(super) fn command(input: &Value) -> Option<Value> {
    let data = &input["data"];
    let id = input["id"].as_str().unwrap_or_default();
    let plan = match input["op"].as_str()? {
        "session_lookup" => {
            if trim(id).is_empty()
                || text(data, "track_id", "").is_empty()
                || !data["seconds"].as_f64().is_some_and(|value| value > 0.0)
            {
                return Some(Value::Null);
            }
            sql("SELECT track_id, played_seconds, completed, skipped, repeated, counted, taste_neutral FROM playback_sessions WHERE session_id = ?", vec![json!(id)])
        }
        "session_checkpoint" => return Some(json!(session_plan(input, id))),
        "dislike" => {
            if id.is_empty() {
                return Some(Value::Null);
            }
            let source = data["source"]
                .as_str()
                .filter(|value| matches!(*value, "youtube" | "soundcloud" | "deezer"));
            let duration = data["duration"].as_f64().filter(|&value| value > 0.0);
            let album = data["album"]
                .as_str()
                .filter(|value| !value.is_empty() && value.len() <= 2048);
            let cover = data["cover_url"]
                .as_str()
                .filter(|value| !value.is_empty() && value.len() <= 8192);
            let details =
                (source.is_some() || duration.is_some() || album.is_some() || cover.is_some())
                    .then(|| {
                        json!({"album":album,"cover_url":cover,"duration":duration,"source":source})
                            .to_string()
                    });
            return Some(json!([
                sql("INSERT INTO disliked_tracks (track_id,title,artist,disliked_at,details) VALUES (?,?,?,datetime('now'),?)
                    ON CONFLICT(track_id) DO UPDATE SET title=excluded.title, artist=excluded.artist,
                    disliked_at=excluded.disliked_at, details=COALESCE(excluded.details,disliked_tracks.details)",
                    vec![json!(id), json!(text(data, "title", "Трек")), json!(artist(data)), json!(details)]),
                sql("DELETE FROM liked_tracks WHERE deezer_id = ?", vec![json!(id)]),
            ]));
        }
        "undislike" => sql(
            "DELETE FROM disliked_tracks WHERE track_id = ?",
            vec![json!(id)],
        ),
        "disliked" => sql(
            "SELECT track_id, title, artist FROM disliked_tracks WHERE track_id <> ''",
            vec![],
        ),
        "has_dislike" => sql(
            "SELECT track_id FROM disliked_tracks WHERE track_id = ?",
            vec![json!(id)],
        ),
        "history_append" => {
            return Some(json!([
                sql("INSERT INTO listening_history (track_id, title, artist, album, cover_url, source, duration) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    vec![json!(id), data["title"].clone(), json!(artist(data)), json!(text(data, "album", "")),
                    json!(text(data, "cover_url", "")), json!(text(data, "source", "soundcloud")), json!(number(data, "duration", 180.0))]),
                sql("DELETE FROM listening_history WHERE id NOT IN (SELECT id FROM listening_history ORDER BY id DESC LIMIT 5000)", vec![]),
            ]));
        }
        "history_read" => {
            let limit = data["limit"].as_f64()?.clamp(1.0, 500.0);
            let filter = if data["unique"] == true {
                "WHERE id IN (SELECT MAX(id) FROM listening_history GROUP BY track_id)"
            } else {
                ""
            };
            sql(format!("SELECT id, track_id, title, artist, album, cover_url, source, duration, played_at FROM listening_history {filter} ORDER BY id DESC LIMIT ?"), vec![json!(limit)])
        }
        "history_clear" => sql("DELETE FROM listening_history", vec![]),
        _ => return None,
    };
    serde_json::to_value(plan).ok()
}
