//! Rank one signed player response. Indices refer to the original YouTube.js
//! objects so the host can process each URL without serializing player state.
use super::compare_youtube_audio;
use serde_json::{json, Value};
use url::Url;

fn audio_codec(codec: &str) -> bool {
    let name = codec.trim().split('.').next().unwrap_or_default();
    ["mp4a", "opus", "vorbis", "mp3", "ac-3", "ec-3"]
        .iter()
        .any(|known| name.eq_ignore_ascii_case(known))
}

fn original(format: &Value) -> bool {
    format["dubbed"] != true
        && format["autoDubbed"] != true
        && format["descriptive"] != true
        && format["secondary"] != true
        && (format["defaultAudio"] != false || format["original"] == true)
}

fn combined_audio(format: &Value, mime: &str) -> bool {
    let mut parts = mime.split(';');
    let container = parts.next().unwrap_or_default();
    (container.eq_ignore_ascii_case("video/mp4") || container.eq_ignore_ascii_case("video/webm"))
        && (format["hasAudio"] == true
            || parts.any(|part| {
                part.trim().split_once('=').is_some_and(|(key, codecs)| {
                    key.eq_ignore_ascii_case("codecs")
                        && codecs.trim_matches('"').split(',').any(audio_codec)
                })
            }))
}

#[derive(Default)]
struct Attributes<'a> {
    media_type: &'a str,
    default: bool,
    uri: &'a str,
    codecs: &'a str,
    resolution: Option<(u32, u32)>,
    bandwidth: u64,
}

// Commas inside quoted CODECS, NAME and URI values belong to the value.
fn attributes(mut text: &str) -> Attributes<'_> {
    let mut attrs = Attributes::default();
    while let Some((key, rest)) = text.split_once('=') {
        let value;
        if let Some(quoted) = rest.strip_prefix('"') {
            let Some((content, tail)) = quoted.split_once('"') else {
                break;
            };
            value = content;
            text = tail.trim_start().strip_prefix(',').unwrap_or_default();
        } else {
            (value, text) = rest.split_once(',').unwrap_or((rest, ""));
        }
        match key.trim() {
            "TYPE" => attrs.media_type = value,
            "DEFAULT" => attrs.default = value == "YES",
            "URI" => attrs.uri = value,
            "CODECS" => attrs.codecs = value,
            "BANDWIDTH" => attrs.bandwidth = value.parse().unwrap_or_default(),
            "RESOLUTION" => {
                attrs.resolution = value
                    .split_once('x')
                    .and_then(|(w, h)| Some((w.parse().ok()?, h.parse().ok()?)));
            }
            _ => {}
        }
    }
    attrs
}

fn media_url(base: &Url, uri: &str) -> Option<Url> {
    if uri.is_empty() || uri.starts_with('#') {
        return None;
    }
    let url = base.join(uri).ok()?;
    let host = url.domain()?;
    (url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && (host == "googlevideo.com" || host.ends_with(".googlevideo.com")))
    .then_some(url)
}

fn preferred_itag(url: &Url) -> bool {
    let path_tag = url
        .path()
        .split_once("/itag/")
        .and_then(|(_, tail)| tail.split('/').next()?.parse::<u32>().ok());
    let itag = path_tag.or_else(|| {
        url.query_pairs()
            .find(|(key, _)| key == "itag")?
            .1
            .parse()
            .ok()
    });
    matches!(itag, Some(140 | 234))
}

#[derive(Default)]
struct Renditions {
    primary: Option<Url>,
    combined: Option<Url>,
}

fn hls(manifest: &str, base: &Url, video: bool) -> Renditions {
    let mut result = Renditions::default();
    let mut best_audio = None;
    let mut best_video = None;
    let mut best_combined = None;
    let mut lines = manifest.lines().map(str::trim).peekable();
    while let Some(line) = lines.next() {
        let (attrs, uri) = if let Some(text) = line.strip_prefix("#EXT-X-MEDIA:") {
            let attrs = attributes(text);
            if video || attrs.media_type != "AUDIO" {
                continue;
            }
            let uri = attrs.uri;
            (attrs, uri)
        } else if let Some(text) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            let attrs = attributes(text);
            if attrs.resolution.is_none() && !attrs.codecs.split(',').all(audio_codec) {
                continue;
            }
            (attrs, lines.peek().copied().unwrap_or_default())
        } else {
            continue;
        };
        let Some(url) = media_url(base, uri) else {
            continue;
        };
        if let Some((width, height)) = attrs.resolution {
            if video {
                let key = (height.abs_diff(720), attrs.bandwidth);
                if best_video.is_none_or(|best| key < best) {
                    best_video = Some(key);
                    result.primary = Some(url);
                }
            } else if attrs.codecs.split(',').any(audio_codec) {
                let key = (u64::from(width) * u64::from(height), attrs.bandwidth);
                if best_combined.is_none_or(|best| key < best) {
                    best_combined = Some(key);
                    result.combined = Some(url);
                }
            }
        } else if !video {
            let key = (attrs.default, preferred_itag(&url), attrs.bandwidth);
            if best_audio.is_none_or(|best| key > best) {
                best_audio = Some(key);
                result.primary = Some(url);
            }
        }
    }
    result
}

fn height(format: &Value) -> u64 {
    format["height"].as_u64().filter(|h| *h > 0).unwrap_or(360)
}

pub(super) fn streams(input: &Value) -> Value {
    let video = input["video"] == true;
    let mut plan = Vec::new();
    let alternate = !video && input["alternate"] == true;
    let mut combined_hls = None;
    if !alternate {
        if let (Some(manifest), Some(base)) = (
            input["manifest"].as_str(),
            input["base"].as_str().and_then(|s| Url::parse(s).ok()),
        ) {
            let renditions = hls(manifest, &base, video);
            if let Some(url) = renditions.primary {
                return json!([{"url": url.as_str()}]);
            }
            combined_hls = renditions.combined;
        }
    }

    let formats = input["formats"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut audio = Vec::new();
    let mut pictures = Vec::new();
    for (index, format) in formats.iter().enumerate() {
        if format["addressed"] != true || format["drm"] == true {
            continue;
        }
        let mime = format["mime"].as_str().unwrap_or_default();
        if video {
            if format["hasVideo"] == true && mime.starts_with("video/mp4") {
                pictures.push(index);
            }
        } else if original(format) {
            if mime.starts_with("audio/") && format["hasVideo"] != true {
                audio.push(index);
            } else if combined_audio(format, mime) {
                pictures.push(index);
            }
        }
    }

    // Switching away from HLS leaves every progressive format eligible.
    let alternate = alternate && (input["hasHls"] != true || !input["excludeItag"].is_null());
    if alternate {
        let rejected = input["excludeItag"].as_u64().or_else(|| {
            let first = audio
                .iter()
                .min_by(|&&a, &&b| compare_youtube_audio(&formats[a], &formats[b], false))?;
            formats[*first]["itag"].as_u64()
        });
        audio.retain(|&i| rejected.is_some_and(|tag| tag != 0 && formats[i]["itag"] != tag));
    }
    audio.sort_by(|&a, &b| compare_youtube_audio(&formats[a], &formats[b], alternate));
    for index in audio {
        plan.push(json!({"index":index}));
    }
    if let Some(url) = combined_hls {
        plan.push(json!({"url":url.as_str(), "combined":true}));
    }
    pictures.sort_by_key(|&i| {
        let h = height(&formats[i]);
        (
            if video { h.abs_diff(720) } else { h },
            formats[i]["bitrate"].as_u64().unwrap_or_default(),
        )
    });
    let rejected = input["excludeItag"]
        .as_u64()
        .or_else(|| pictures.first().and_then(|&i| formats[i]["itag"].as_u64()));
    for index in pictures {
        if !alternate || formats[index]["itag"].as_u64() != rejected {
            plan.push(json!({"index":index, "combined":!video}));
        }
    }
    Value::Array(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hls_preserves_signed_queries_and_rejects_untrusted_origins() {
        let plan = streams(&json!({
            "base": "https://rr1.googlevideo.com/list/master.m3u8",
            "manifest": concat!(
                "#EXT-X-MEDIA:TYPE=AUDIO,DEFAULT=YES,URI=\"//evil.test/itag/234/x\"\r\n",
                "#EXT-X-MEDIA:TYPE=AUDIO,DEFAULT=YES,URI=\"https://me:password@rr1.googlevideo.com/x\"\r\n",
                "#EXT-X-MEDIA:TYPE=AUDIO,DEFAULT=NO,URI=\"dub?itag=140\"\r\n",
                "#EXT-X-MEDIA:TYPE=AUDIO,NAME=\"Voice, original\",DEFAULT=YES,URI=\"../audio?x=a,b&n=%2B\"\r\n"
            )
        }));
        assert_eq!(
            plan,
            json!([{"url":"https://rr1.googlevideo.com/audio?x=a,b&n=%2B"}])
        );
    }

    #[test]
    fn direct_audio_precedes_combined_hls_and_small_progressive_video() {
        let mut input = json!({
            "base": "https://rr1.googlevideo.com/master.m3u8",
            "manifest": "#EXT-X-STREAM-INF:RESOLUTION=320x180,CODECS=\"avc1,mp4a.40.2\"\n180.m3u8",
            "formats": [
                {"addressed":true,"mime":"video/mp4","hasAudio":true,"height":360,"itag":18},
                {"addressed":true,"mime":"audio/mp4","itag":140,"drm":true},
                {"addressed":true,"mime":"audio/mp4","itag":140,"dubbed":true},
                {"addressed":true,"mime":"audio/webm","itag":251},
                {"addressed":true,"mime":"audio/mp4","itag":140},
                {"addressed":false,"mime":"audio/mp4","itag":140},
                {"addressed":true,"mime":"video/mp4; codecs=\"avc1, mp4a.40.2\"","height":144,"itag":17}
            ]
        });
        assert_eq!(
            streams(&input),
            json!([
                {"index":4}, {"index":3},
                {"url":"https://rr1.googlevideo.com/180.m3u8","combined":true},
                {"index":6,"combined":true}, {"index":0,"combined":true}
            ])
        );
        input["alternate"] = json!(true);
        input["excludeItag"] = json!(140);
        assert_eq!(
            streams(&input),
            json!([
                {"index":3}, {"index":6,"combined":true}, {"index":0,"combined":true}
            ])
        );
    }

    #[test]
    fn clip_prefers_720p_then_lower_bitrate_and_preserves_input_order_for_ties() {
        let formats = [ (1080, 100), (720, 300), (720, 100), (720, 100) ].map(|(height, bitrate)| {
            json!({"addressed":true,"mime":"video/mp4","hasVideo":true,"height":height,"bitrate":bitrate})
        });
        let plan = streams(&json!({"video":true, "formats":formats}));
        let indices: Vec<_> = plan
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["index"].as_u64().unwrap())
            .collect();
        assert_eq!(indices, [2, 3, 1, 0]);
    }
}
