use crate::dispatch_packet;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

mod soundcloud;
mod youtube;

static PREVIEW: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:^|[/?&=_-])(?:preview|snip|snipped)(?:$|[/?&=_.-])").unwrap()
});

fn preview_url(value: &Value) -> bool {
    value.as_str().is_some_and(|url| PREVIEW.is_match(url))
}

fn duration(value: &Value) -> f64 {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse::<f64>().ok())
        .filter(|value| value.is_finite())
        .unwrap_or(0.0)
}

fn preview_format(format: &Value, full_duration: f64) -> bool {
    let length = duration(&format["duration"]);
    format["snipped"] == true
        || preview_url(&format["url"])
        || (length > 0.0
            && length <= 35_000.0
            && full_duration >= 60_000.0
            && full_duration > length * 1.5)
}

fn restricted_track(track: &Value) -> bool {
    let length = duration(&track["duration"]);
    let full = duration(&track["full_duration"]);
    matches!(track["policy"].as_str(), Some("BLOCK" | "SNIP"))
        || track["monetization_model"] == "SUB_HIGH_TIER"
        || track["streamable"] == false
        || (length > 0.0 && length <= 35_000.0 && full >= 60_000.0)
        || track["media"]["transcodings"]
            .as_array()
            .is_some_and(|formats| {
                formats
                    .iter()
                    .all(|format| preview_format(format, full.max(length)))
            })
}

fn full_soundcloud_format(format: &Value, full: f64) -> bool {
    format["is_legacy_transcoding"] != true
        && format["url"]
            .as_str()
            .is_some_and(|url| !url.is_empty() && !url.contains("encrypted"))
        && matches!(
            format["format"]["protocol"].as_str(),
            Some("progressive" | "hls")
        )
        && !preview_format(format, full)
}

fn compare_youtube_audio(a: &Value, b: &Value, alternate: bool) -> std::cmp::Ordering {
    let preferences = if alternate {
        [251.0, 140.0]
    } else {
        [140.0, 251.0]
    };
    let rank = |format: &Value| {
        format["itag"]
            .as_f64()
            .and_then(|itag| preferences.iter().position(|value| *value == itag))
            .unwrap_or(2)
    };
    let bitrate = |format: &Value| {
        format["bitrate"]
            .as_f64()
            .filter(|value| *value != 0.0)
            .or_else(|| format["audioBitrate"].as_f64())
            .unwrap_or_default()
    };
    rank(a)
        .cmp(&rank(b))
        .then_with(|| bitrate(b).total_cmp(&bitrate(a)))
}

fn best_youtube_audio(formats: &[Value], alternate: bool, excluded: Option<f64>) -> Option<usize> {
    formats
        .iter()
        .enumerate()
        .filter(|(_, format)| excluded.is_none() || format["itag"].as_f64() != excluded)
        .min_by(|(_, a), (_, b)| compare_youtube_audio(a, b, alternate))
        .map(|(index, _)| index)
}

fn youtube_audio(input: &Value) -> Option<usize> {
    let formats = input["formats"].as_array()?;
    let primary = best_youtube_audio(formats, false, None);
    if input["alternate"] != true {
        return primary;
    }
    let excluded = input["excludeItag"]
        .as_f64()
        .or_else(|| primary.and_then(|index| formats[index]["itag"].as_f64()))
        .filter(|value| *value != 0.0)?;
    best_youtube_audio(formats, true, Some(excluded))
}

fn command(bytes: &[u8]) -> Option<Vec<u8>> {
    let input: Value = serde_json::from_slice(bytes).ok()?;
    let value = &input["value"];
    let full = duration(&input["fullDuration"]);
    let result = match input["op"].as_str()? {
        "soundcloud_preview_url" => json!(preview_url(value)),
        "soundcloud_preview_format" => json!(preview_format(value, full)),
        "soundcloud_full_format" => json!(full_soundcloud_format(value, full)),
        "soundcloud_restricted_track" => json!(restricted_track(value)),
        "soundcloud_track" => soundcloud::track(value),
        "soundcloud_tracks" => {
            Value::Array(value.as_array()?.iter().map(soundcloud::track).collect())
        }
        "youtube_audio_format" => json!(youtube_audio(&input)),
        "youtube_streams" => youtube::streams(&input),
        _ => return None,
    };
    serde_json::to_vec(&result).ok()
}

#[no_mangle]
pub extern "C" fn provider_policy(length: usize) -> i32 {
    dispatch_packet(length, command)
}
