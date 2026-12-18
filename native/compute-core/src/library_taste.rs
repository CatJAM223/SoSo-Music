use regex::Regex;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};
use unicode_normalization::UnicodeNormalization;

pub const TRACKS_SQL: &str = "
    SELECT l.deezer_id AS id, l.title, l.artist, 1 AS liked FROM liked_tracks l
    WHERE NOT EXISTS (SELECT 1 FROM taste_exclusions x WHERE x.scope='track' AND x.id=
            CASE WHEN substr(l.deezer_id,1,3)='dz_' THEN substr(l.deezer_id,4) ELSE l.deezer_id END)
      AND NOT EXISTS (SELECT 1 FROM disliked_tracks d WHERE d.track_id=l.deezer_id)
    UNION ALL
    SELECT p.track_deezer_id AS id, p.title, p.artist, 0 AS liked FROM playlist_tracks p
    WHERE NOT EXISTS (SELECT 1 FROM taste_exclusions x WHERE x.scope='track' AND x.id=
            CASE WHEN substr(p.track_deezer_id,1,3)='dz_' THEN substr(p.track_deezer_id,4) ELSE p.track_deezer_id END)
      AND NOT EXISTS (SELECT 1 FROM taste_exclusions x WHERE x.scope='playlist' AND x.id=p.playlist_id)
      AND NOT EXISTS (SELECT 1 FROM disliked_tracks d WHERE d.track_id=p.track_deezer_id)";

pub fn artist_key(value: &str) -> String {
    static SEPARATOR: OnceLock<Regex> = OnceLock::new();
    let separator = SEPARATOR.get_or_init(|| Regex::new(r"[^\p{L}\p{N}]+").unwrap());
    let normalized = value.nfkc().collect::<String>().to_lowercase();
    separator.replace_all(&normalized, " ").trim().to_owned()
}

pub fn last_fm_title(title: &str, artist: &str) -> String {
    strip_title(title, &artist_key(artist))
}

fn strip_title(title: &str, normalized_artist: &str) -> String {
    static PREFIX: OnceLock<Regex> = OnceLock::new();
    static DECORATION: OnceLock<Regex> = OnceLock::new();
    // Keep ECMAScript whitespace and line terminators so existing Last.fm cache keys still match.
    const WS: &str = r"[\x09-\x0D\x20\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
    const LINE: &str = r"[^\n\r\u{2028}\u{2029}]";
    let prefix = PREFIX
        .get_or_init(|| Regex::new(&format!(r"^({LINE}+?){WS}+[-–—]{WS}+({LINE}+)$")).unwrap());
    let decoration = DECORATION.get_or_init(|| {
        Regex::new(&format!(r"(?i){WS}*[\(\[](?:official(?:{WS}+(?:music|lyric))?{WS}+(?:video|audio)|lyrics?|visuali[sz]er|[0-9]+p)[\)\]]")).unwrap()
    });
    let song = prefix
        .captures(title)
        .as_ref()
        .filter(|captures| artist_key(&captures[1]) == normalized_artist)
        .and_then(|captures| captures.get(2))
        .map_or(title, |capture| capture.as_str());
    super::trim(&decoration.replace_all(song, "")).to_owned()
}

pub fn track_key(artist: &str, title: &str) -> (String, String) {
    let artist = artist_key(artist);
    let title = artist_key(&strip_title(title, &artist));
    let key = serde_json::to_string(&[&artist, &title]).expect("strings serialize to JSON");
    (key, artist)
}

pub fn has_track_metadata(artist: &str, title: &str) -> bool {
    !super::trim(artist).is_empty() && !super::trim(title).is_empty()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tags {
    pub genres: Vec<String>,
    pub updated_at: Option<f64>,
}

#[derive(Deserialize)]
pub struct Track {
    pub artist: String,
    pub liked: bool,
    pub tags: Option<Tags>,
}

#[derive(Serialize)]
struct Genre<'a> {
    name: &'a str,
    tracks: usize,
    share: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary<'a> {
    total_tracks: usize,
    known: usize,
    matched: usize,
    updated_at: Option<f64>,
    auto_analyze: bool,
    genres: Vec<Genre<'a>>,
}

pub fn summarize(tracks: &[Track], auto_analyze: bool) -> Summary<'_> {
    let mut artist_weights = HashMap::new();
    let mut known = 0;
    let mut updated_at = Some(0.0_f64);
    for track in tracks {
        if let Some(tags) = &track.tags {
            known += 1;
            updated_at = updated_at
                .zip(tags.updated_at)
                .map(|(latest, at)| latest.max(at));
            if !tags.genres.is_empty() {
                *artist_weights.entry(track.artist.as_str()).or_insert(0.0) +=
                    base_weight(track.liked);
            }
        }
    }
    let mut genre_indices = HashMap::new();
    let mut genres: Vec<Genre<'_>> = Vec::new();
    let mut matched = 0;
    let mut total_weight = 0.0;
    let mut seen = HashSet::new();
    for (track, tags) in tracks.iter().filter_map(|track| {
        let tags = track.tags.as_ref()?;
        (!tags.genres.is_empty()).then_some((track, tags))
    }) {
        matched += 1;
        // A large discography must not outweigh every other artist in the library.
        let weight =
            base_weight(track.liked) * (6.0 / artist_weights[track.artist.as_str()]).min(1.0);
        total_weight += weight;
        seen.clear();
        for name in tags
            .genres
            .iter()
            .map(String::as_str)
            .filter(|name| seen.insert(*name))
        {
            let index = *genre_indices.entry(name).or_insert_with(|| {
                genres.push(Genre {
                    name,
                    tracks: 0,
                    share: 0.0,
                });
                genres.len() - 1
            });
            genres[index].tracks += 1;
            genres[index].share += weight;
        }
    }
    for genre in &mut genres {
        genre.share /= total_weight;
    }
    Summary {
        total_tracks: tracks.len(),
        known,
        matched,
        updated_at: updated_at.filter(|_| known > 0),
        auto_analyze,
        genres,
    }
}

fn base_weight(liked: bool) -> f64 {
    if liked {
        2.0
    } else {
        0.5
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_keys_and_last_fm_titles_survive_unicode_and_provider_markers() {
        assert_eq!(
            last_fm_title(
                "ＡＲＴＩＳＴ\u{feff}–\u{a0}Song (Official Music Video) [1080p]",
                "Artist"
            ),
            "Song"
        );
        assert_eq!(
            track_key("КИНО", "Кино — Группа крови (Remix)").0,
            "[\"кино\",\"группа крови remix\"]"
        );
        assert_eq!(
            last_fm_title("Artist — Live\nRecording", "Artist"),
            "Artist — Live\nRecording"
        );
        assert_eq!(
            last_fm_title("Artist\u{85}—\u{85}Song", "Artist"),
            "Artist\u{85}—\u{85}Song"
        );
    }

    #[test]
    fn summary_counts_empty_results_and_weights_unique_tags() {
        let rows: Vec<Track> = serde_json::from_value(serde_json::json!([
            {"artist":"artist", "liked":true, "tags":{"genres":["rock", "rock"], "updatedAt":9}},
            {"artist":"other", "liked":false, "tags":{"genres":["jazz"], "updatedAt":10}},
            {"artist":"missing", "liked":true, "tags":{"genres":[], "updatedAt":11}},
            {"artist":"pending", "liked":true},
        ]))
        .unwrap();
        let report = summarize(&rows, true);
        assert_eq!(
            (report.total_tracks, report.known, report.matched),
            (4, 3, 2)
        );
        assert_eq!(report.updated_at, Some(11.0));
        assert_eq!(
            (
                report.genres[0].name,
                report.genres[0].tracks,
                report.genres[0].share
            ),
            ("rock", 1, 0.8)
        );
        assert_eq!(report.genres[1].share, 0.2);
    }
}
