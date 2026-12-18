use super::{
    number, read_bytes, text, value_string, Http, ImportError, ImportResult, Playlist, Track,
    MAX_TRACKS,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, ImageFormat, ImageReader, Limits};
use regex::Regex;
use reqwest::{header, Method, Url};
use serde_json::Value;
use std::{collections::HashSet, io::Cursor, sync::LazyLock, time::Duration};

pub struct Link {
    pub url: Url,
    owner: String,
    kind: String,
    hash: String,
}

impl Link {
    pub fn parse(url: &Url) -> Option<Self> {
        if !matches!(
            url.host_str()?,
            "vk.ru" | "vk.com" | "m.vk.ru" | "m.vk.com" | "www.vk.ru" | "www.vk.com"
        ) {
            return None;
        }
        static PATH: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"(?:audio_playlist|/music/playlist/)(-?[0-9]+)_([0-9]+)(?:_([a-zA-Z0-9]+))?",
            )
            .unwrap()
        });
        let query = |name| {
            url.query_pairs()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.into_owned())
                .unwrap_or_default()
        };
        let path = format!("{} {} {}", url.path(), query("act"), query("z"));
        let found = PATH.captures(&path)?;
        let hash = found
            .get(3)
            .map_or_else(|| query("access_hash"), |value| value.as_str().to_owned());
        if hash.len() > 128 || !hash.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
            return None;
        }
        let owner = found[1].to_owned();
        let kind = found[2].to_owned();
        let path = if hash.is_empty() {
            format!("{owner}_{kind}")
        } else {
            format!("{owner}_{kind}_{hash}")
        };
        let url = Url::parse(&format!("https://vk.ru/audio_playlist{path}")).ok()?;
        Some(Self {
            url,
            owner,
            kind,
            hash,
        })
    }
}

fn hosts(url: &Url, list: &[&str]) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.host_str().is_some_and(|host| {
            list.iter().any(|suffix| {
                host == *suffix
                    || host
                        .strip_suffix(suffix)
                        .is_some_and(|prefix| prefix.ends_with('.'))
            })
        })
}

pub fn navigation(url: &Url) -> bool {
    hosts(url, &["vk.ru", "vk.com", "vk.id"])
}

pub fn playlist_page(url: &Url) -> bool {
    static PATH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^/(?:audio_playlist|audios(?:-?[0-9]+)?(?:/|$)|music/playlist/)").unwrap()
    });
    navigation(url) && PATH.is_match(url.path())
}

pub async fn read(
    link: &Link,
    http: &impl super::PlaylistTransport,
    desktop: bool,
) -> ImportResult<Playlist> {
    let endpoint = Url::parse(if desktop {
        "https://vk.ru/al_audio.php"
    } else {
        "https://m.vk.ru/audio"
    })
    .unwrap();
    let referer = if desktop { &link.url } else { &endpoint };
    let mut state = Pagination {
        title: "Плейлист VK".into(),
        offset: 0,
        tracks: Vec::new(),
        cover: None,
        seen: HashSet::new(),
    };
    for _ in 0..100 {
        let offset = state.offset.to_string();
        let body = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs([
                ("act", "load_section"),
                ("al", "1"),
                ("owner_id", &link.owner),
                ("playlist_id", &link.kind),
                ("offset", &offset),
                ("type", "playlist"),
                ("access_hash", &link.hash),
                ("is_loading_all", "1"),
            ])
            .finish();
        let page = http.json(&endpoint, Some(body), Some(referer)).await?;
        if state.add(link, &page)? {
            return Ok(Playlist {
                source: "vk",
                url: link.url.to_string(),
                title: state.title,
                tracks: state.tracks,
                cover: state.cover,
            });
        }
    }
    Err(ImportError::new(
        "incomplete",
        "Не удалось загрузить весь плейлист VK.",
    ))
}

struct Pagination {
    title: String,
    cover: Option<String>,
    offset: usize,
    seen: HashSet<String>,
    tracks: Vec<Track>,
}

impl Pagination {
    fn add(&mut self, link: &Link, page: &Value) -> ImportResult<bool> {
        let candidates = page["data"]
            .as_array()
            .or_else(|| page["payload"][1].as_array());
        let (wrapper, rows) = candidates.into_iter().flatten()
            .find_map(|value| value["list"].as_array().or_else(|| value["playlist"]["list"].as_array())
                .map(|rows| (value, rows)))
            .ok_or_else(|| ImportError::new("access",
                "VK не отдал список треков без входа. Откройте плейлист в окне VK и войдите в аккаунт, если потребуется."))?;
        let get = |key: &str| {
            wrapper["playlist"]
                .get(key)
                .or_else(|| wrapper.get(key))
                .unwrap_or(&Value::Null)
        };
        if [("ownerId", &link.owner), ("id", &link.kind)]
            .iter()
            .any(|(key, wanted)| {
                !get(key).is_null() && value_string(get(key)).as_deref() != Some(wanted)
            })
        {
            return Err(ImportError::new(
                "access",
                "VK вернул другой плейлист. Откройте исходную ссылку и повторите загрузку.",
            ));
        }
        if let Some(title) = ["title", "name"]
            .iter()
            .map(|key| text(get(key)))
            .find(|title| !title.is_empty())
        {
            self.title = title;
        }
        if self.cover.is_none() {
            self.cover = ["thumb", "cover", "coverUrl", "cover_url"]
                .iter()
                .find_map(|key| {
                    let thumb = get(key);
                    thumb
                        .as_str()
                        .or_else(|| {
                            [
                                "photo_600",
                                "photo_300",
                                "photo_270",
                                "photo_135",
                                "photo_68",
                                "url",
                            ]
                            .iter()
                            .find_map(|size| thumb[*size].as_str())
                        })
                        .filter(|url| !url.is_empty() && url.len() <= 4096)
                        .map(str::to_owned)
                });
        }
        for row in rows {
            let track = track(row)?.ok_or_else(|| ImportError::new("incomplete",
                "Не удалось прочитать часть записей VK. Импорт остановлен, чтобы не потерять песни."))?;
            if self.seen.insert(track.id.clone()) {
                self.tracks.push(track);
            }
        }
        if self.tracks.len() > MAX_TRACKS {
            return Err(ImportError::new(
                "incomplete",
                "Поддерживаются плейлисты до 10 000 треков.",
            ));
        }
        let count = ["totalCount", "count", "total"]
            .iter()
            .find_map(|key| number(get(key)));
        let more = ["hasMore", "has_more"]
            .iter()
            .find(|key| !get(key).is_null())
            .map(|key| match get(key) {
                Value::Bool(value) => *value,
                Value::Number(value) => value.as_f64() != Some(0.0),
                Value::String(value) => !value.is_empty(),
                _ => true,
            })
            .unwrap_or_else(|| count.is_some_and(|value| value > self.tracks.len() as f64));
        if !more {
            if let Some(count) = count.filter(|value| *value > self.tracks.len() as f64) {
                return Err(ImportError::new(
                    "incomplete",
                    format!(
                        "Получено {} из {count} треков VK. Импорт остановлен.",
                        self.tracks.len()
                    ),
                ));
            }
            return Ok(true);
        }
        if rows.is_empty() || self.tracks.len() <= self.offset {
            return Err(ImportError::new("incomplete",
                "VK перестал отдавать новые треки до конца плейлиста. Попробуйте повторить загрузку."));
        }
        self.offset += rows.len();
        Ok(false)
    }
}

fn track(row: &Value) -> ImportResult<Option<Track>> {
    let result = if row.is_array() {
        let (Some(id), Some(owner), Some(_), Some(_)) = (
            value_string(&row[0]),
            value_string(&row[1]),
            row[3].as_str(),
            row[4].as_str(),
        ) else {
            return Ok(None);
        };
        Track {
            id: format!("{owner}_{id}"),
            title: text(&row[3]),
            artist: text(&row[4]),
            duration: number(&row[5]).unwrap_or_default(),
        }
    } else {
        let Some(id) = value_string(&row["id"]) else {
            return Ok(None);
        };
        if value_string(&row["title"]).is_none() {
            return Ok(None);
        }
        let performer = row
            .get("artist")
            .filter(|value| value_string(value).is_some())
            .unwrap_or(&row["performer"]);
        if value_string(performer).is_none() {
            return Ok(None);
        }
        Track {
            id: format!(
                "{}_{id}",
                value_string(&row["owner_id"]).unwrap_or_default()
            ),
            title: text(&row["title"]),
            artist: text(performer),
            duration: number(&row["duration"]).unwrap_or_default(),
        }
    };
    if result.title.contains('\u{fffd}') || result.artist.contains('\u{fffd}') {
        return Err(ImportError::new("incomplete",
            "VK вернул повреждённые названия треков. Загрузите список заново, чтобы сохранить кириллицу."));
    }
    Ok(Some(result))
}

pub async fn cover(raw: &str, http: &Http<'_>) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    if !hosts(
        &url,
        &[
            "userapi.com",
            "vkuserphoto.ru",
            "vkuser.net",
            "vk.com",
            "vk.ru",
        ],
    ) {
        return None;
    }
    let response = http
        .request(Method::GET, &url)
        .header(header::ACCEPT, "image/jpeg,image/png,image/webp")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let (mime, bytes) = read_bytes(response, 10 * 1024 * 1024).await.ok()?;
    encode_cover(&mime, bytes).await
}

async fn encode_cover(mime: &str, bytes: Vec<u8>) -> Option<String> {
    let format = match mime.split(';').next()?.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" => ImageFormat::Jpeg,
        "image/png" => ImageFormat::Png,
        "image/webp" => ImageFormat::WebP,
        _ => return None,
    };
    tokio::task::spawn_blocking(move || {
        let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
        let mut limits = Limits::default();
        limits.max_image_width = Some(8192);
        limits.max_image_height = Some(8192);
        limits.max_alloc = Some(192 * 1024 * 1024);
        reader.limits(limits);
        let picture = reader.decode().ok()?;
        let side = picture.width().min(picture.height());
        let square = picture
            .crop_imm(
                (picture.width() - side) / 2,
                (picture.height() - side) / 2,
                side,
                side,
            )
            .resize_exact(512, 512, FilterType::Lanczos3)
            .to_rgb8();
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, 80)
            .encode_image(&square)
            .ok()?;
        (jpeg.len() < 560000).then(|| format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)))
    })
    .await
    .ok()
    .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn cover_is_a_local_jpeg_or_omitted() {
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(8, 4)
            .write_to(&mut bytes, ImageFormat::Png)
            .unwrap();
        let result = encode_cover("image/png", bytes.into_inner()).await.unwrap();
        assert!(result.starts_with("data:image/jpeg;base64,"));
        assert!(encode_cover("image/jpeg", vec![0; 30]).await.is_none());
        assert!(encode_cover("text/html", vec![0; 30]).await.is_none());
    }

    #[test]
    fn authenticated_vk_reading_supports_legacy_encoding_and_rejects_mismatched_lists() {
        let source = "<!json>{\"data\":[{\"playlist\":{\"id\":14,\"ownerId\":123,\"title\":\"Русский список\",\"totalCount\":1},\"list\":[[1,2,\"\",\"песня\",\"исполнитель\",90]]}]}";
        let (bytes, _, _) = encoding_rs::WINDOWS_1251.encode(source);
        let decoded = super::super::decode("text/html", &bytes, true).unwrap();
        let page: Value = serde_json::from_str(decoded.strip_prefix("<!json>").unwrap()).unwrap();
        let link =
            Link::parse(&Url::parse("https://vk.com/music/playlist/123_14").unwrap()).unwrap();
        let mut pagination = Pagination {
            title: String::new(),
            cover: None,
            offset: 0,
            seen: HashSet::new(),
            tracks: Vec::new(),
        };
        assert!(pagination.add(&link, &page).unwrap());
        assert_eq!(pagination.title, "Русский список");
        assert_eq!(pagination.tracks[0].artist, "исполнитель");
        assert_eq!(
            pagination
                .add(&link, &json!({"data":[{"id":15,"list":[]}]}))
                .unwrap_err()
                .code,
            "access"
        );
        assert!(!navigation(
            &Url::parse("https://vk.com.example.org/").unwrap()
        ));
    }
}
