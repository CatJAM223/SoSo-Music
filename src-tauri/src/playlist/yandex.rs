use super::{number, text, value_string, ImportError, ImportResult, Playlist, Track, MAX_TRACKS};
use percent_encoding::percent_decode_str;
use regex::Regex;
use reqwest::Url;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

pub struct Link {
    path: String,
}

impl Link {
    pub fn parse(url: &Url) -> Option<Self> {
        static UUID: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r"(?i)^/playlists/((?:[a-z]{2}\.)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/?$",
            )
            .unwrap()
        });
        static OLD: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^/users/([^/]+)/playlists/([0-9]+)/?$").unwrap());
        if !matches!(
            url.host_str()?,
            "music.yandex.ru" | "music.yandex.com" | "music.yandex.kz" | "music.yandex.by"
        ) {
            return None;
        }
        if let Some(found) = UUID.captures(url.path()) {
            return Some(Self {
                path: format!("/playlists/{}", &found[1]),
            });
        }
        let found = OLD.captures(url.path())?;
        let owner = percent_decode_str(&found[1]).decode_utf8().ok()?;
        if !(1..=150).contains(&owner.len())
            || !owner
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_.@-".contains(&byte))
        {
            return None;
        }
        Some(Self {
            path: format!(
                "/users/{}/playlists/{}",
                owner.replace('@', "%40"),
                &found[2]
            ),
        })
    }

    fn api(&self) -> Url {
        let url = format!("https://api.music.yandex.net{}", self.path);
        Url::parse(&url.replacen(
            "/playlists/",
            "/playlist/",
            usize::from(self.path.starts_with("/playlists/")),
        ))
        .unwrap()
    }
}

pub async fn read(link: &Link, http: &impl super::PlaylistTransport) -> ImportResult<Playlist> {
    let mut url = link.api();
    url.set_query(Some("page=0&page-size=1000"));
    let first = http.json(&url, None, None).await?;
    let record = &first["result"];
    if !first["error"].is_null() || !record.is_object() || record["visibility"] == "private" {
        return Err(ImportError::new("access", "Плейлист Яндекс Музыки недоступен. Отключите «Приватный плейлист» и скопируйте ссылку через «Поделиться»."));
    }
    let expected = number(&record["trackCount"])
        .filter(|value| (0.0..=MAX_TRACKS as f64).contains(value) && value.fract() == 0.0)
        .map(|value| value as usize)
        .ok_or_else(|| {
            ImportError::new("incomplete",
            "Не удалось определить размер плейлиста. Поддерживаются плейлисты до 10 000 треков.")
        })?;
    let mut entries = record["tracks"].as_array().cloned().unwrap_or_default();
    let fingerprint = |entries: &[Value]| {
        entries
            .iter()
            .map(|value| value_string(&value["id"]))
            .collect::<Vec<_>>()
    };
    let mut pages = HashSet::from([fingerprint(&entries)]);
    for page in 1..11 {
        if entries.len() >= expected {
            break;
        }
        url.set_query(Some(&format!("page={page}&page-size=1000")));
        let next = http.json(&url, None, None).await?;
        let Some(next) = next["result"]["tracks"].as_array() else {
            break;
        };
        if next.is_empty() || !pages.insert(fingerprint(next)) {
            break;
        }
        entries.extend(next.iter().cloned());
    }
    if entries.len() != expected {
        return Err(ImportError::new(
            "incomplete",
            format!(
                "Получено {} из {expected} треков. Импорт неполного плейлиста остановлен.",
                entries.len()
            ),
        ));
    }
    let missing: Vec<_> = entries
        .iter()
        .filter(|value| track(value).is_none())
        .filter_map(|value| value_string(&value["id"]))
        .collect();
    let mut metadata = HashMap::new();
    for part in missing.chunks(100) {
        let form = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("track-ids", &part.join(","))
            .finish();
        let response = http
            .json(
                &Url::parse("https://api.music.yandex.net/tracks").unwrap(),
                Some(form),
                None,
            )
            .await?;
        if let Some(rows) = response["result"].as_array() {
            for row in rows {
                if let Some(id) = value_string(&row["id"]) {
                    metadata.insert(id, row.clone());
                }
            }
        }
    }
    let tracks = entries.iter().map(|entry| track(entry).or_else(||
        value_string(&entry["id"]).and_then(|id| metadata.get(&id)).and_then(track)))
        .collect::<Option<Vec<_>>>().ok_or_else(|| ImportError::new("incomplete",
            "Для части песен площадка не вернула название и исполнителя. Попробуйте повторить загрузку."))?;
    let title = text(&record["title"]);
    Ok(Playlist {
        source: "yandex",
        url: format!("https://music.yandex.ru{}", link.path),
        title: if title.is_empty() {
            "Плейлист Яндекс Музыки".into()
        } else {
            title
        },
        tracks,
        cover: None,
    })
}

fn track(entry: &Value) -> Option<Track> {
    let value = entry
        .get("track")
        .filter(|value| !value.is_null())
        .unwrap_or(entry);
    let id = value_string(&value["id"])?;
    value_string(&value["title"])?;
    let title = [text(&value["title"]), text(&value["version"])]
        .into_iter()
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>()
        .join(" — ");
    let artist = value["artists"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|artist| text(&artist["name"]))
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>()
        .join(", ");
    let duration = (number(&value["durationMs"]).unwrap_or_default() / 1000.0).round();
    Some(Track {
        id,
        title,
        artist,
        duration,
    })
}
