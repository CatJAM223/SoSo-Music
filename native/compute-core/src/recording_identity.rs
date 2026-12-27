use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

static RELEASE_LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\[(](?:official (?:audio|video|music video)|audio|lyrics?)[\])]").unwrap()
});
static NON_METADATA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]").unwrap());

fn normalize(value: &Value) -> String {
    let value = value
        .as_str()
        .unwrap_or_default()
        .nfkc()
        .collect::<String>()
        .to_lowercase();
    let value = RELEASE_LABEL.replace_all(&value, "");
    NON_METADATA.replace_all(&value, "").into_owned()
}

pub(super) fn metadata(track: &Value) -> (String, String, f64) {
    let artist = &track["artist"];
    let artist = normalize(if artist.is_string() {
        artist
    } else {
        &artist["name"]
    });
    (
        normalize(&track["title"]),
        artist,
        track["duration"].as_f64().unwrap_or_default(),
    )
}

pub fn recording_metadata_match(wanted: &Value, candidate: &Value) -> u8 {
    let (title, artist, duration) = metadata(wanted);
    let (candidate_title, candidate_artist, candidate_duration) = metadata(candidate);
    let prefixed_title = candidate_title
        .strip_prefix(&artist)
        .is_some_and(|suffix| suffix == title);
    flags(
        !title.is_empty() && !artist.is_empty(),
        title == candidate_title,
        artist == candidate_artist,
        prefixed_title,
        duration,
        candidate_duration,
    )
}

pub(super) fn flags(
    valid: bool,
    same_title: bool,
    same_artist: bool,
    prefixed_title: bool,
    duration: f64,
    candidate_duration: f64,
) -> u8 {
    let gap = (duration - candidate_duration).abs();
    let duration_ok = duration <= 0.0
        || candidate_duration <= 0.0
        || gap <= 15.0_f64.min(5.0_f64.max(duration * 0.07));
    let imported = valid && duration_ok && ((same_title && same_artist) || prefixed_title);
    let canonical = valid
        && same_title
        && same_artist
        && duration > 0.0
        && candidate_duration > 0.0
        && gap <= 2.0;
    u8::from(imported) | (u8::from(canonical) << 1)
}
