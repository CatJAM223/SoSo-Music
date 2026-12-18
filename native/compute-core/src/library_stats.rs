use super::{sql, Statement};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};

fn artwork(id: &str) -> String {
    let usable = |column| {
        format!(
            "{column} IS NOT NULL AND TRIM({column}) <> ''
        AND LOWER({column}) NOT LIKE '%unsplash.com%'
        AND ({column} LIKE 'https://%' OR {column} LIKE 'http://%')"
        )
    };
    format!(
        "COALESCE(
            (SELECT l.cover_url FROM liked_tracks l WHERE l.deezer_id = {id} AND {} LIMIT 1),
            (SELECT recent.cover_url FROM listening_history recent WHERE recent.track_id = {id}
             AND {} ORDER BY recent.played_at DESC, recent.id DESC LIMIT 1),
            '')",
        usable("l.cover_url"),
        usable("recent.cover_url")
    )
}

// Only merge aliases explicitly linked by the recording catalog. A legacy ID
// shared by different providers may be ambiguous and must keep its own key.
const TRACK_KEY: &str = "COALESCE(
    (SELECT MIN(r.recording_id) FROM provider_tracks r WHERE r.legacy_id=s.track_id
     HAVING COUNT(DISTINCT r.recording_id)=1), 'track:' || s.track_id)";

pub(super) fn overview() -> Statement {
    sql(
        format!("SELECT COALESCE(SUM(play_count), 0) AS totalPlays,
         COUNT(DISTINCT {TRACK_KEY}) AS uniqueTracks, COUNT(DISTINCT soso_fold(TRIM(artist))) AS uniqueArtists,
         COALESCE(SUM(repeat_count), 0) AS totalRepeats, COALESCE(SUM(complete_count), 0) AS totalCompletions,
         (SELECT COUNT(*) FROM liked_tracks) AS likedCount,
         (SELECT COALESCE(SUM(played_seconds), 0) FROM playback_sessions) AS measuredSeconds,
         COALESCE((SELECT played_seconds FROM listening_daily_time WHERE day = date('now', 'localtime')), 0) AS todaySeconds
         FROM track_scrobbles s WHERE play_count > 0"),
        vec![],
    )
}

fn ranked_tracks(source: &str, count: &str, column: &str, limit: u32) -> Statement {
    let cover = artwork("s.track_id");
    sql(
        format!(
            "WITH ranked AS (
           SELECT MIN(s.track_id) AS id, {count} AS {column}
           FROM {source} GROUP BY {TRACK_KEY}
           ORDER BY {column} DESC, id LIMIT {limit}
         )
         SELECT ranked.id, s.title, s.artist, {cover} AS cover_url, ranked.{column}
         FROM ranked JOIN track_scrobbles s ON s.track_id=ranked.id
         ORDER BY ranked.{column} DESC, ranked.id"
        ),
        vec![],
    )
}

pub(super) fn details() -> HashMap<&'static str, Statement> {
    let week =
        "p.counted=1 AND p.started_at >= datetime('now','localtime','start of day','-6 days','utc')
                AND p.started_at < datetime('now','localtime','start of day','+1 day','utc')";
    let week_tracks =
        format!("playback_sessions p JOIN track_scrobbles s ON s.track_id=p.track_id WHERE {week}");
    let week_days = "BETWEEN date('now','localtime','-6 days') AND date('now','localtime')";
    let weekly = format!(
        "SELECT COUNT(*) AS plays, COUNT(DISTINCT {TRACK_KEY}) AS uniqueTracks,
         COUNT(DISTINCT soso_fold(TRIM(s.artist))) AS uniqueArtists,
         (SELECT COALESCE(SUM(played_seconds), 0) FROM listening_daily_time WHERE day {week_days}) AS measuredSeconds,
         COALESCE(SUM(p.completed), 0) AS completions, COALESCE(SUM(p.repeated), 0) AS repeats,
         (SELECT COUNT(*) FROM liked_tracks WHERE date(liked_at, 'localtime') {week_days}) AS likes
         FROM {week_tracks}"
    );
    HashMap::from([
        ("weekly", sql(weekly, vec![])),
        ("weeklyTopTracks", ranked_tracks(&week_tracks, "COUNT(*)", "play_count", 5)),
        ("weeklyTopArtists", sql(format!(
            "SELECT MAX(TRIM(s.artist)) AS artist, COUNT(*) AS plays,
             COALESCE((SELECT f.picture_url FROM followed_artists f WHERE soso_fold(TRIM(f.name)) = soso_fold(TRIM(s.artist))
                       AND f.picture_url <> '' LIMIT 1), '') AS picture_url
             FROM {week_tracks} GROUP BY soso_fold(TRIM(s.artist)) ORDER BY plays DESC, artist LIMIT 5"
        ), vec![])),
        ("weeklyTimes", sql(format!("SELECT day, played_seconds AS seconds FROM listening_daily_time WHERE day {week_days}"), vec![])),
        ("weeklyActivity", sql(format!(
            "SELECT date(p.started_at, 'localtime') AS day, COUNT(*) AS plays
             FROM playback_sessions p WHERE {week} GROUP BY day ORDER BY day ASC"
        ), vec![])),
        ("mostReplayed", ranked_tracks("track_scrobbles s WHERE s.repeat_count > 0", "SUM(s.repeat_count)", "repeat_count", 1)),
        ("topTracks", ranked_tracks("track_scrobbles s WHERE s.play_count > 0", "SUM(s.play_count)", "play_count", 10)),
        ("topArtists", sql(
            "SELECT MAX(TRIM(artist)) AS artist, SUM(play_count) AS plays FROM track_scrobbles WHERE play_count > 0
             GROUP BY soso_fold(TRIM(artist)) ORDER BY plays DESC, artist LIMIT 8", vec![])),
        ("activity", sql(
            "SELECT date(started_at, 'localtime') AS day, COUNT(*) AS plays
             FROM playback_sessions WHERE counted=1
             AND started_at >= datetime('now','localtime','start of day','-13 days','utc')
             AND started_at < datetime('now','localtime','start of day','+1 day','utc')
             GROUP BY day ORDER BY day ASC", vec![])),
    ])
}

fn rows(input: &Value) -> &[Value] {
    input.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn number(input: &Value, key: &str) -> f64 {
    input[key]
        .as_f64()
        .or_else(|| {
            input[key]
                .as_str()
                .and_then(|value| super::trim(value).parse().ok())
        })
        .unwrap_or_default()
}

fn string(input: &Value) -> String {
    input
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| input.to_string())
}

fn top_tracks(input: &Value, count: &str) -> Vec<Value> {
    rows(input).iter().map(|row| json!({
        "id": string(&row["id"]), "title": string(&row["title"]), "artist": string(&row["artist"]),
        "cover_url": row["cover_url"].as_str().unwrap_or_default(), (count): number(row, count),
    })).collect()
}

fn percentage(part: f64, total: f64) -> f64 {
    if total > 0.0 {
        (part / total * 100.0 + 0.5).floor()
    } else {
        0.0
    }
}

fn top_artists(input: &Value, total: f64, weekly: bool) -> Vec<Value> {
    rows(input)
        .iter()
        .map(|row| {
            let plays = number(row, "plays");
            let mut item = json!({ "artist": string(&row["artist"]), "plays": plays,
            "sharePercent": percentage(plays, total) });
            if weekly {
                item["picture_url"] = json!(row["picture_url"].as_str().unwrap_or_default())
            }
            item
        })
        .collect()
}

pub(super) fn summary(overview: &Value, facts: &Value) -> Value {
    let total = number(overview, "totalPlays");
    let week = &facts["weekly"][0];
    let mut weekly_days = BTreeMap::<_, (f64, f64)>::new();
    for row in rows(&facts["weeklyActivity"]) {
        weekly_days.entry(string(&row["day"])).or_default().0 = number(row, "plays");
    }
    for row in rows(&facts["weeklyTimes"]) {
        weekly_days.entry(string(&row["day"])).or_default().1 = number(row, "seconds");
    }
    let weekly_activity: Vec<_> = weekly_days.into_iter().map(|(day, (plays, seconds))| {
        json!({ "day": day, "plays": plays, "measuredSeconds": seconds })
    }).collect();
    let week_plays = number(week, "plays");
    let weekly = json!({
        "plays": week_plays, "measuredSeconds": number(week, "measuredSeconds"),
        "uniqueTracks": number(week, "uniqueTracks"), "uniqueArtists": number(week, "uniqueArtists"),
        "completions": number(week, "completions"), "repeats": number(week, "repeats"), "likes": number(week, "likes"),
        "topTracks": top_tracks(&facts["weeklyTopTracks"], "play_count"),
        "topArtists": top_artists(&facts["weeklyTopArtists"], week_plays, true), "activity": weekly_activity,
    });
    let seconds = number(overview, "measuredSeconds");
    let completions = number(overview, "totalCompletions");
    let mut hours = (seconds / 3600.0).floor();
    let mut minutes = ((seconds % 3600.0) / 60.0 + 0.5).floor();
    if minutes >= 60.0 {
        hours += 1.0;
        minutes = 0.0
    }
    let activity: Vec<_> = rows(&facts["activity"])
        .iter()
        .map(|row| json!({ "day": string(&row["day"]), "plays": number(row, "plays") }))
        .collect();
    json!({
        "totalPlays": total, "uniqueTracks": number(overview, "uniqueTracks"),
        "uniqueArtists": number(overview, "uniqueArtists"), "likedCount": number(overview, "likedCount"),
        "approxHours": hours, "approxMinutes": minutes, "measuredSeconds": seconds,
        "todaySeconds": number(overview, "todaySeconds"), "weekly": weekly,
        "totalRepeats": number(overview, "totalRepeats"), "totalCompletions": completions,
        "completionRate": percentage(completions, total).min(100.0),
        "mostReplayedTrack": top_tracks(&facts["mostReplayed"], "repeat_count").into_iter().next(),
        "topTracks": top_tracks(&facts["topTracks"], "play_count"),
        "topArtists": top_artists(&facts["topArtists"], total, false), "activity": activity,
    })
}
