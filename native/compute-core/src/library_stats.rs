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

pub(super) fn overview() -> Statement {
    sql(
        "SELECT COALESCE(SUM(play_count), 0) AS totalPlays,
         COUNT(*) AS uniqueTracks, COUNT(DISTINCT LOWER(artist)) AS uniqueArtists,
         COALESCE(SUM(repeat_count), 0) AS totalRepeats, COALESCE(SUM(complete_count), 0) AS totalCompletions,
         (SELECT COUNT(*) FROM liked_tracks) AS likedCount,
         (SELECT COALESCE(SUM(played_seconds), 0) FROM playback_sessions) AS measuredSeconds,
         COALESCE((SELECT played_seconds FROM listening_daily_time WHERE day = date('now', 'localtime')), 0) AS todaySeconds
         FROM track_scrobbles",
        vec![],
    )
}

pub(super) fn smart(input: &Value) -> Option<Statement> {
    let query = match input["kind"].as_str()? {
        "top" => "SELECT s.track_id AS id, s.title, s.artist, COALESCE(l.album, '') AS album,
                  COALESCE(l.cover_url, '') AS cover_url, COALESCE(l.preview_url, '') AS preview_url,
                  COALESCE(l.duration, 180) AS duration, s.play_count
                  FROM track_scrobbles s LEFT JOIN liked_tracks l ON l.deezer_id = s.track_id
                  ORDER BY s.play_count DESC LIMIT ?",
        "recent" => "SELECT deezer_id AS id, title, artist, album, cover_url, preview_url, duration,
                     0 AS play_count FROM liked_tracks ORDER BY liked_at DESC LIMIT ?",
        "forgotten" => "SELECT l.deezer_id AS id, l.title, l.artist, l.album, l.cover_url, l.preview_url, l.duration,
                        COALESCE(s.play_count, 0) AS play_count
                        FROM liked_tracks l LEFT JOIN track_scrobbles s ON s.track_id = l.deezer_id
                        WHERE s.track_id IS NULL OR s.last_played_at < datetime('now', '-30 days')
                        ORDER BY COALESCE(s.last_played_at, l.liked_at) ASC LIMIT ?",
        "repeat" => "SELECT s.track_id AS id, s.title, s.artist, COALESCE(l.album, '') AS album,
                     COALESCE(l.cover_url, '') AS cover_url, COALESCE(l.preview_url, '') AS preview_url,
                     COALESCE(l.duration, 180) AS duration, s.repeat_count AS play_count
                     FROM track_scrobbles s LEFT JOIN liked_tracks l ON l.deezer_id = s.track_id
                     WHERE s.repeat_count > 0 ORDER BY s.repeat_count DESC LIMIT ?",
        _ => return None,
    };
    Some(sql(query, vec![input["limit"].clone()]))
}

pub(super) fn details() -> HashMap<&'static str, Statement> {
    let week = "date(played_at, 'localtime') >= date('now', 'localtime', '-6 days')";
    let week_sessions = "date(started_at, 'localtime') >= date('now', 'localtime', '-6 days')";
    let artwork_history = artwork("h.track_id");
    let artwork_scrobbles = artwork("s.track_id");
    let weekly = format!(
        "SELECT COUNT(*) AS plays, COUNT(DISTINCT track_id) AS uniqueTracks, COUNT(DISTINCT LOWER(artist)) AS uniqueArtists,
         (SELECT COALESCE(SUM(played_seconds), 0) FROM listening_daily_time WHERE day >= date('now', 'localtime', '-6 days')) AS measuredSeconds,
         (SELECT COALESCE(SUM(completed), 0) FROM playback_sessions WHERE {week_sessions}) AS completions,
         (SELECT COALESCE(SUM(repeated), 0) FROM playback_sessions WHERE {week_sessions}) AS repeats,
         (SELECT COUNT(*) FROM liked_tracks WHERE date(liked_at, 'localtime') >= date('now', 'localtime', '-6 days')) AS likes
         FROM listening_history WHERE {week}"
    );
    HashMap::from([
        ("weekly", sql(weekly, vec![])),
        ("weeklyTopTracks", sql(format!(
            "SELECT h.track_id AS id, MAX(h.title) AS title, MAX(h.artist) AS artist, {artwork_history} AS cover_url, COUNT(*) AS play_count
             FROM listening_history h WHERE {week} GROUP BY h.track_id ORDER BY play_count DESC LIMIT 5"
        ), vec![])),
        ("weeklyTopArtists", sql(format!(
            "SELECT MAX(h.artist) AS artist, COUNT(*) AS plays,
             COALESCE((SELECT f.picture_url FROM followed_artists f WHERE LOWER(f.name) = LOWER(h.artist)
                       AND f.picture_url <> '' LIMIT 1), '') AS picture_url
             FROM listening_history h WHERE {week} GROUP BY LOWER(h.artist) ORDER BY plays DESC LIMIT 5"
        ), vec![])),
        ("weeklyTimes", sql("SELECT day, played_seconds AS seconds FROM listening_daily_time WHERE day >= date('now', 'localtime', '-6 days')", vec![])),
        ("weeklyActivity", sql(format!(
            "SELECT date(played_at, 'localtime') AS day, COUNT(*) AS plays
             FROM listening_history WHERE {week} GROUP BY day ORDER BY day ASC"
        ), vec![])),
        ("mostReplayed", sql(format!(
            "SELECT s.track_id AS id, s.title, s.artist, s.repeat_count, {artwork_scrobbles} AS cover_url
             FROM track_scrobbles s WHERE s.repeat_count > 0 ORDER BY s.repeat_count DESC LIMIT 1"
        ), vec![])),
        ("topTracks", sql(format!(
            "SELECT s.track_id AS id, s.title, s.artist, s.play_count, {artwork_scrobbles} AS cover_url
             FROM track_scrobbles s ORDER BY s.play_count DESC LIMIT 10"
        ), vec![])),
        ("topArtists", sql(
            "SELECT MAX(artist) AS artist, SUM(play_count) AS plays FROM track_scrobbles
             GROUP BY LOWER(artist) ORDER BY plays DESC LIMIT 8", vec![])),
        ("activity", sql(
            "SELECT date(played_at, 'localtime') AS day, COUNT(*) AS plays
             FROM listening_history WHERE date(played_at, 'localtime') >= date('now', 'localtime', '-13 days')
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
    if total == 0.0 {
        return json!({
            "totalPlays": 0, "uniqueTracks": 0, "uniqueArtists": 0, "likedCount": 0, "approxHours": 0,
            "topTracks": [], "topArtists": [], "activity": [], "todaySeconds": 0, "weekly": weekly,
        });
    }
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
