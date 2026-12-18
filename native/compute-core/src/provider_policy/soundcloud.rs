use super::{duration, full_soundcloud_format, restricted_track};
use crate::text::{fix_mojibake, looks_damaged, trim, JS_SPACE};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

const AUDIO_EXTENSION: &str = "m4a|mp3|wav|flac|aac|ogg|opus|webm|mp4";

fn catalog_regex(pattern: &str) -> Regex {
    let pattern = pattern
        .replace(r"\s", &format!("[{JS_SPACE}]"))
        .replace("{extensions}", AUDIO_EXTENSION);
    Regex::new(&pattern).expect("valid SoundCloud catalog expression")
}

static TITLE_CLEANUP: LazyLock<[Regex; 4]> = LazyLock::new(|| {
    [
        r"(?i)\s*[(\[](?:youtube|yt|audio|video)?\s*\.?(?:{extensions})[)\]]",
        r"(?i)\s*[-–—_]?\s*(?:(?:official\s+)?(?:video|audio|music\s+video|lyric\s+video|visualizer)?\s*[-–—_]?\s*)?(?:youtube|yt|soundcloud|vk|y2mate|ssyoutube)?\.(?:{extensions})(?-u:\b)",
        r"(?i)\s*[-–—]\s*(?:YouTube|SoundCloud|VK)$",
        r"(?i)\.(?:{extensions})$",
    ]
    .map(catalog_regex)
});

static VERSION_SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
    catalog_regex(
        r"(?i)^(?:remix|vip|edit|acoustic|mix|cover|slowed|sped up|reverb|instrumental)(?-u:\b)",
    )
});

static EXPORT_SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
    catalog_regex(
        r"(?i)^(?:(?:youtube|yt|audio|video|track|official\s*(?:video|audio)?)\.?(?:{extensions})?|\.(?:{extensions}))$",
    )
});

static TAGS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r#""([^"]+)"|'([^']+)'|([^{JS_SPACE}]+)"#)).unwrap());

fn tags(value: &Value) -> Vec<&str> {
    TAGS.captures_iter(text(value))
        .filter_map(|groups| (1..=3).find_map(|index| groups.get(index)))
        .map(|tag| trim(tag.as_str()))
        .filter(|tag| !tag.is_empty())
        .collect()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn first_text<'a>(values: impl IntoIterator<Item = &'a str>) -> &'a str {
    values
        .into_iter()
        .find(|value| !value.is_empty())
        .unwrap_or_default()
}

fn provider_id(value: &Value) -> Option<String> {
    match value {
        Value::String(id) if !id.is_empty() => Some(id.clone()),
        Value::Number(id) if id.as_f64() != Some(0.0) => Some(id.to_string()),
        _ => None,
    }
}

fn track_title_and_artist(item: &Value) -> (String, String) {
    let mut artist = fix_mojibake(text(&item["publisher_metadata"]["artist"]));
    let mut title = fix_mojibake(first_text([trim(text(&item["title"])), "Untitled Track"]));
    for pattern in TITLE_CLEANUP.iter() {
        title = pattern.replace_all(&title, "").into_owned();
    }
    title = trim(&title).to_owned();

    if let Some((prefix, suffix)) = title.split_once(" - ") {
        let suffix = trim(suffix);
        if EXPORT_SUFFIX.is_match(suffix) {
            title = fix_mojibake(prefix);
        } else if !VERSION_SUFFIX.is_match(suffix) {
            if artist.is_empty() || looks_damaged(&artist) {
                artist = fix_mojibake(prefix);
            }
            title = fix_mojibake(suffix);
        }
    }
    (title, artist)
}

fn uploader_is_artist(uploader: &str, artist: &str) -> bool {
    if uploader.is_empty() || artist.is_empty() {
        return false;
    }
    static NON_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]+").unwrap());
    static COLLABORATORS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)[,&/]|\\bfeat\\.?\\b|\\bwith\\b").unwrap());
    let normalize = |name: &str| NON_NAME.replace_all(&name.to_lowercase(), "").into_owned();
    let uploader = normalize(uploader);
    let target = normalize(artist);
    target.is_empty()
        || (!uploader.is_empty() && (uploader.contains(&target) || target.contains(&uploader)))
        || COLLABORATORS
            .split(artist)
            .map(normalize)
            .any(|name| name.encode_utf16().count() >= 3 && uploader.contains(&name))
}

pub(super) fn track(item: &Value) -> Value {
    let Some(id) = provider_id(&item["id"]) else {
        return Value::Null;
    };
    if text(&item["title"]).is_empty() || restricted_track(item) {
        return Value::Null;
    }
    let length = duration(&item["duration"]);
    let seconds = (length / 1000.0).round();
    if seconds <= 0.0 {
        return Value::Null;
    }
    let full = duration(&item["full_duration"]).max(length);
    let formats = item["media"]["transcodings"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let format = formats
        .iter()
        .filter(|format| full_soundcloud_format(format, full))
        .min_by_key(|format| format["format"]["protocol"] != "progressive");

    let (title, mut artist) = track_title_and_artist(item);
    let uploader = fix_mojibake(text(&item["user"]["username"]));
    let uploader = trim(&uploader);
    if artist.is_empty() || looks_damaged(&artist) {
        artist = first_text([uploader, "Unknown Artist"]).to_owned();
    }
    let artist = fix_mojibake(&artist);
    let is_artist = uploader_is_artist(uploader, &artist);
    let avatar = if is_artist {
        text(&item["user"]["avatar_url"])
    } else {
        ""
    };
    let image = first_text([text(&item["artwork_url"]), avatar]);
    let artist_id = is_artist
        .then(|| provider_id(&item["user"]["id"]))
        .flatten()
        .unwrap_or_else(|| {
            static SPACE: LazyLock<Regex> = LazyLock::new(|| catalog_regex(r"\s+"));
            SPACE.replace_all(&artist.to_lowercase(), "_").into_owned()
        });
    let album = &item["publisher_metadata"];
    let album = fix_mojibake(first_text([
        text(&album["album_title"]),
        text(&album["release_title"]),
        "Single",
    ]));

    let mut result = json!({
        "id": item["id"],
        "title": title,
        "duration": seconds,
        "preview": format.map_or("", |format| text(&format["url"])),
        "artist": {
            "id": format!("sc_art_{artist_id}"), "name": artist,
            "picture_medium": avatar, "source": "soundcloud"
        },
        "album": {"id": format!("sc_track_album_{id}"), "title": album, "cover_small": image},
        "genre": fix_mojibake(text(&item["genre"])),
        "tags": tags(&item["tag_list"]),
        "resolvedStreamUrl": "",
        "source": "soundcloud"
    });
    if !formats.is_empty() && format.is_none() {
        result["playbackUnavailable"] = Value::Bool(true);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repairs_catalog_text_and_keeps_only_the_recording_artwork() {
        let item = json!({
            "id":"1234", "title":"Ïðèâåò - Ìèð (YouTube.mp3)", "duration":189500,
            "tag_list":"pop \"dream pop\" 'post punk'", "user":{"id":12,"username":"Reposts","avatar_url":"avatar"},
            "media":{"transcodings":[
                {"url":"full-hls","format":{"protocol":"hls"}},
                {"url":"full-progressive","format":{"protocol":"progressive"}}
            ]}
        });
        let converted = track(&item);
        assert_eq!(converted["title"], "Мир");
        assert_eq!(converted["duration"], 190.0);
        assert_eq!(converted["artist"]["name"], "Привет");
        assert_eq!(converted["artist"]["picture_medium"], "");
        assert_eq!(converted["album"]["cover_small"], "");
        assert_eq!(converted["preview"], "full-progressive");
        assert_eq!(converted["tags"], json!(["pop", "dream pop", "post punk"]));
    }
}
