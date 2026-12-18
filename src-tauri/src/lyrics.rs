use crate::library::LibraryHost;
use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use reqwest::{Client, Url};
use serde_json::{json, Value};
use soso_karaoke::lyrics::{
    align, parse_lrc, parse_plain, score, title_score, version_penalty, Candidate, Line,
};
use std::{sync::LazyLock, time::Duration};
use tauri::{AppHandle, Manager};

fn aliases(artist: &str) -> &'static [&'static str] {
    match artist.to_lowercase().as_str() {
        "гроб" => &["Гражданская Оборона", "Егор Летов", "Егор и Опизденевшие"],
        "гр.об." => &["Гражданская Оборона", "Егор Летов"],
        "гр. об." => &["Гражданская Оборона", "Егор Летов"],
        "гр об" => &["Гражданская Оборона", "Егор Летов"],
        "гражданская оборона" => &["Гражданская Оборона", "ГрОб", "Егор Летов"],
        "егор летов" => &["Егор Летов", "Гражданская Оборона"],
        "киш" => &["Король и Шут"],
        "король и шут" => &["Король и Шут", "КиШ"],
        "лсп" => &["ЛСП", "LSP"],
        "lsp" => &["LSP", "ЛСП"],
        "би-2" => &["Би-2", "БИ-2"],
        "би 2" => &["Би-2"],
        "oxxxymiron" => &["Oxxxymiron", "Оксимирон"],
        "оксимирон" => &["Oxxxymiron", "Оксимирон"],
        "noize mc" => &["Noize MC", "Нойз МС"],
        "нойз мс" => &["Noize MC", "Нойз МС"],
        "miyagi" => &["Miyagi & Эндшпиль", "Miyagi & Andy Panda", "Miyagi"],
        "мияви" => &["Miyagi"],
        "эндшпиль" => &["Miyagi & Эндшпиль", "Andy Panda"],
        "andy panda" => &["Andy Panda", "Miyagi & Andy Panda"],
        "скриптонит" => &["Скриптонит", "Scriptonite"],
        "scriptonite" => &["Скриптонит", "Scriptonite"],
        "фараон" => &["PHARAOH", "Pharaoh"],
        "pharaoh" => &["PHARAOH", "Pharaoh"],
        "zivert" => &["Zivert", "Зиверт"],
        "зиверт" => &["Zivert", "Зиверт"],
        "кино" => &["Кино", "Виктор Цой"],
        "виктор цой" => &["Виктор Цой", "Кино"],
        "сплин" => &["Сплин", "Александр Васильев"],
        "наутилус помпилиус" => &[
            "Nautilus Pompilius",
            "Наутилус Помпилиус",
            "Вячеслав Бутусов",
        ],
        "nautilus pompilius" => &["Nautilus Pompilius", "Наутилус Помпилиус"],
        "ддт" => &["ДДТ", "Юрий Шевчук"],
        "ddt" => &["ДДТ"],
        "ария" => &["Ария", "Валерий Кипелов"],
        "кипелов" => &["Кипелов", "Ария"],
        "земфира" => &["Земфира", "Zemfira"],
        "мумий тролль" => &["Мумий Тролль", "Mumiy Troll"],
        "сектор газа" => &["Сектор Газа", "Юрий Хой"],
        "пикник" => &["Пикник", "Эдмунд Шклярский"],
        "агата кристи" => &["Агата Кристи", "Вадим Самойлов", "Глеб Самойлов"],
        "порнофильмы" => &["Порнофильмы"],
        "валентин стрыкало" => &["Валентин Стрыкало", "Юрий Каплан"],
        "пошлая молли" => &["Пошлая Молли"],
        "любэ" => &["Любэ", "Любе"],
        "любе" => &["Любэ", "Любе"],
        _ => &[],
    }
}

fn seconds(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.parse().ok())
        .filter(|v| v.is_finite() && *v > 0.)
}

fn cache_key(title: &str, artist: &str, duration: Option<f64>) -> String {
    json!([
        "lyrics-v4",
        artist.trim().to_lowercase(),
        title.trim().to_lowercase(),
        duration.map(|n| n.round() as u64)
    ])
    .to_string()
}

pub async fn request(app: &AppHandle, client: Client, input: &Value, private: bool) -> Value {
    let title = input["title"].as_str().unwrap_or("").trim();
    let artist = input["artist"].as_str().unwrap_or("").trim();
    if title.is_empty() || artist.is_empty() || title.len() > 4096 || artist.len() > 4096 {
        return Value::Null;
    }
    let duration = seconds(&input["duration"]);
    let key = cache_key(title, artist, duration);
    // The player indicator and the open view often ask about the same recording together.
    // Recheck the persistent cache after the first request finishes.
    type Lookup = std::sync::Weak<tokio::sync::Mutex<()>>;
    static REQUESTS: LazyLock<std::sync::Mutex<std::collections::HashMap<String, Lookup>>> =
        LazyLock::new(Default::default);
    let lock = {
        let mut requests = REQUESTS.lock().unwrap_or_else(|e| e.into_inner());
        requests.retain(|_, lock| lock.strong_count() > 0);
        let slot = requests.entry(key.clone()).or_default();
        let lock = slot.upgrade().unwrap_or_default();
        *slot = std::sync::Arc::downgrade(&lock);
        lock
    };
    let _guard = lock.lock().await;
    let db = app.state::<LibraryHost>();
    if let Ok(Some(lines)) = db.cached_lyrics(key.clone()).await {
        return lines;
    }
    if private {
        return Value::Null;
    }
    let Ok(Some(lines)) = tokio::time::timeout(
        Duration::from_secs(18),
        lookup(&client, title, artist, duration),
    )
    .await
    else {
        return Value::Null;
    };
    let synced = lines[0].timing.time >= 0.;
    let value = json!(lines);
    let _ = db
        .write_provider_data(
            app,
            "library:storeLyrics".into(),
            json!({"key":key,"lines":value,"synced":synced}),
        )
        .await;
    value
}

trait Provider {
    async fn fetch(&self, url: Url) -> Option<Value>;
}

async fn get(client: &impl Provider, mut url: Url, params: &[(&str, &str)]) -> Option<Value> {
    if !params.is_empty() {
        url.query_pairs_mut().extend_pairs(params);
    }
    client.fetch(url).await
}

impl Provider for Client {
    async fn fetch(&self, url: Url) -> Option<Value> {
        let mut res = self
            .get(url)
            .header(
                "User-Agent",
                concat!("SoSoMusic/", env!("CARGO_PKG_VERSION")),
            )
            .timeout(Duration::from_millis(3500))
            .send()
            .await
            .ok()?;
        if !res.status().is_success() {
            return None;
        }
        let mut data = Vec::new();
        while let Some(chunk) = res.chunk().await.ok()? {
            if data.len() + chunk.len() > 4 * 1024 * 1024 {
                return None;
            }
            data.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&data).ok()
    }
}

fn parse_result(value: &Value, target: Option<f64>) -> Option<Vec<Line>> {
    let source = seconds(&value["duration"]);
    if source.zip(target).is_none_or(|(a, b)| (a - b).abs() <= 12.) {
        if let Some(raw) = value["syncedLyrics"].as_str() {
            let mut lines = parse_lrc(raw);
            if lines.len() >= 4 {
                if let Some(shifted) = align(
                    lines.iter().map(|l| l.timing.clone()).collect(),
                    source,
                    target,
                ) {
                    for (line, timing) in lines.iter_mut().zip(shifted) {
                        line.timing = timing
                    }
                }
                return Some(lines);
            }
        }
    }
    let plain = parse_plain(value["plainLyrics"].as_str()?);
    (!plain.is_empty()).then_some(plain)
}

fn rank(value: &Value, title: &str, artist: &str, duration: Option<f64>) -> i32 {
    score(
        Candidate {
            title: value["trackName"].as_str().unwrap_or("").to_owned(),
            artist: value["artistName"].as_str().unwrap_or("").to_owned(),
            duration: seconds(&value["duration"]),
            synced: value["syncedLyrics"]
                .as_str()
                .is_some_and(|s| !s.is_empty()),
            plain: value["plainLyrics"].as_str().is_some_and(|s| !s.is_empty()),
        },
        title,
        artist,
        duration,
    )
}

fn search_title(title: &str) -> String {
    static EDIT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)[(\[][^\])]*(feat|remaster|live|deluxe|version|edit|edition|mono|stereo|official)[^\])]*[)\]]|-\s*(remaster|live|deluxe|single|radio).*").unwrap()
    });
    let original = title.replace(['«', '»', '"'], "");
    let clean = EDIT.replace_all(&original, "");
    if clean.trim().is_empty() {
        original.trim().into()
    } else {
        clean.trim().into()
    }
}

fn matches_direct(value: &Value, title: &str, artist: &str, duration: Option<f64>) -> bool {
    let candidate = value["trackName"].as_str().unwrap_or("");
    (candidate.is_empty() || title_score(candidate, title) > 0)
        && version_penalty(candidate) == 0
        && (candidate.is_empty()
            || value["artistName"].as_str().is_none_or(str::is_empty)
            || rank(value, title, artist, duration) >= 500)
}

async fn lookup(
    client: &impl Provider,
    title: &str,
    artist: &str,
    duration: Option<f64>,
) -> Option<Vec<Line>> {
    let query = search_title(title);
    let title = query.as_str();
    let primary = artist
        .split([',', '&', '/'])
        .next()?
        .replace(['«', '»', '"'], "");
    let artist = primary.trim();
    if artist.is_empty() || title.is_empty() {
        return None;
    }
    let dur = duration.map(|v| v.round().to_string());
    let hosts = ["https://lrclib.net/api/", "https://lrcmux.dev/api/"];
    for name in std::iter::once(artist).chain(
        aliases(artist)
            .iter()
            .copied()
            .filter(|n| !n.eq_ignore_ascii_case(artist)),
    ) {
        let mut params = vec![("track_name", title), ("artist_name", name)];
        if let Some(d) = dur.as_deref() {
            params.push(("duration", d))
        }
        for base in hosts {
            let Some(v) = get(client, Url::parse(&format!("{base}get")).ok()?, &params).await
            else {
                continue;
            };
            if matches_direct(&v, title, name, duration) {
                if let Some(lines) = parse_result(&v, duration) {
                    return Some(lines);
                }
            }
        }
        let a = format!("{name} {title}");
        let b = format!("{title} {name}");
        for base in hosts {
            let url = Url::parse(&format!("{base}search")).ok()?;
            let first = [("q", a.as_str())];
            let second = [("q", b.as_str())];
            let (left, right) =
                tokio::join!(get(client, url.clone(), &first), get(client, url, &second));
            let mut options: Vec<_> = [left, right]
                .iter()
                .flatten()
                .flat_map(|v| v.as_array().into_iter().flatten())
                .map(|v| (rank(v, title, name, duration), v.clone()))
                .filter(|(s, _)| *s >= 500)
                .collect();
            options.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
            for (_, v) in options {
                if let Some(lines) = parse_result(&v, duration) {
                    return Some(lines);
                }
            }
        }
    }
    if let Some(lines) = kugou(client, artist, title, duration).await {
        return Some(lines);
    }
    let mut params = vec![("artist", artist), ("title", title)];
    if let Some(d) = dur.as_deref() {
        params.push(("duration", d))
    }
    if let Some(v) = get(
        client,
        Url::parse("https://lrcmux.dev/api/get").ok()?,
        &params,
    )
    .await
    {
        if matches_direct(&v, title, artist, duration) {
            if let Some(lines) = parse_result(&v, duration) {
                return Some(lines);
            }
        }
    }
    let mut url = Url::parse("https://api.lyrics.ovh/v1").ok()?;
    url.path_segments_mut().ok()?.extend([artist, title]);
    let v = get(client, url, &[]).await?;
    let lines = parse_plain(v["lyrics"].as_str()?);
    (!lines.is_empty()).then_some(lines)
}

async fn kugou(
    client: &impl Provider,
    artist: &str,
    title: &str,
    duration: Option<f64>,
) -> Option<Vec<Line>> {
    let url = Url::parse(
        "https://mobilecdn.kugou.com/api/v3/search/song?format=json&page=1&pagesize=5&showtype=1",
    )
    .ok()?;
    let v = get(client, url, &[("keyword", &format!("{artist} {title}"))]).await?;
    for item in v["data"]["info"].as_array()?.iter().take(5) {
        let song = item["songname"].as_str().unwrap_or("");
        let singer = item["singername"].as_str().unwrap_or("");
        let source = seconds(&item["duration"]);
        let candidate =
            json!({"trackName":song,"artistName":singer,"duration":source,"syncedLyrics":"yes"});
        if title_score(song, title) == 0
            || rank(&candidate, title, artist, duration) < 500
            || source
                .zip(duration)
                .is_some_and(|(a, b)| (a - b).abs() > 12.)
        {
            continue;
        }
        let ms = (source.or(duration).unwrap_or_default() * 1000.)
            .round()
            .to_string();
        let Some(result) = get(
            client,
            Url::parse("https://krcs.kugou.com/search?ver=1&man=yes&client=mobi").ok()?,
            &[
                ("keyword", song),
                ("duration", &ms),
                ("hash", item["hash"].as_str().unwrap_or("")),
            ],
        )
        .await
        else {
            continue;
        };
        let entry = &result["candidates"][0];
        let id = entry["id"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| entry["id"].as_u64().map(|n| n.to_string()));
        let (Some(id), Some(access)) = (id, entry["accesskey"].as_str()) else {
            continue;
        };
        let Some(data) = get(
            client,
            Url::parse("https://lyrics.kugou.com/download?ver=1&client=pc&fmt=lrc&charset=utf8")
                .ok()?,
            &[("id", &id), ("accesskey", access)],
        )
        .await
        else {
            continue;
        };
        if let Some(bytes) = data["content"]
            .as_str()
            .and_then(|s| STANDARD.decode(s).ok())
        {
            let value = json!({"duration":source,"syncedLyrics":String::from_utf8_lossy(&bytes)});
            if let Some(lines) = parse_result(&value, duration) {
                return Some(lines);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(fn(&Url) -> Option<Value>);
    impl Provider for Fixture {
        async fn fetch(&self, url: Url) -> Option<Value> {
            (self.0)(&url)
        }
    }
    const SONG: &str = "[00:10]A\n[00:20]B\n[00:30]C\n[00:40]D";

    #[tokio::test]
    async fn search_does_not_confuse_short_titles() {
        let catalog = Fixture(|url| {
            (url.path()=="/api/search").then(||json!([
            {"trackName":"Другая Я","artistName":"Группа","duration":200,"syncedLyrics":SONG},
            {"trackName":"Я","artistName":"Группа","duration":200,"syncedLyrics":SONG}
        ]))
        });
        let lines = lookup(&catalog, "Я", "Группа", Some(208.)).await.unwrap();
        assert_eq!(lines[0].timing.time, 18.);
        assert!(lookup(&catalog, "Я", "Группа", Some(235.)).await.is_none());
        assert!(lookup(&catalog, "Др", "Группа", Some(200.)).await.is_none());
    }

    #[tokio::test]
    async fn fallback_checks_duration_and_never_downloads_an_unrelated_song() {
        let catalog = Fixture(|url| match url.host_str()? {
            "mobilecdn.kugou.com" => Some(
                json!({"data":{"info":[{"songname":"Другая Я","singername":"Группа","duration":200}]}}),
            ),
            "krcs.kugou.com" | "lyrics.kugou.com" => panic!("unrelated recording"),
            "lrcmux.dev" if url.query_pairs().any(|(key, _)| key == "artist") => {
                Some(json!({"duration":"235","syncedLyrics":SONG,"plainLyrics":"One\nTwo"}))
            }
            _ => None,
        });
        let lines = lookup(&catalog, "Я", "Группа", Some(200.)).await.unwrap();
        assert_eq!(lines.len(), 2);
        assert!(lines.iter().all(|l| l.timing.time < 0.));
    }

    #[tokio::test]
    async fn kugou_decodes_and_aligns_the_matching_recording() {
        let catalog = Fixture(|url| match url.host_str()? {
            "mobilecdn.kugou.com" => Some(
                json!({"data":{"info":[{"songname":"Я","singername":"Группа","duration":200}]}}),
            ),
            "krcs.kugou.com" => Some(json!({"candidates":[{"id":42,"accesskey":"test"}]})),
            "lyrics.kugou.com" => Some(json!({"content":STANDARD.encode(SONG)})),
            _ => None,
        });
        let lines = lookup(&catalog, "Я", "Группа", Some(203.)).await.unwrap();
        assert_eq!(lines[0].timing.time, 13.);
    }

    #[test]
    fn search_titles_and_candidates() {
        assert_eq!(search_title("Song (2011 Remaster)"), "Song");
        assert_eq!(search_title("«Песня» [feat. Singer]"), "Песня");
        assert_eq!(search_title("Song - Live"), "Song");
        assert_eq!(search_title("Live"), "Live");
        assert!(!matches_direct(
            &json!({"trackName":"Другая Я","artistName":"Группа"}),
            "Я",
            "Группа",
            Some(200.)
        ));
        assert!(matches_direct(
            &json!({"trackName":"Я","artistName":"Группа"}),
            "Я",
            "Группа",
            Some(200.)
        ));
        assert!(matches_direct(
            &json!({"duration":"235"}),
            "Я",
            "Группа",
            Some(200.)
        ));
    }
    #[test]
    fn sqlite_reuses_only_the_requested_recording() {
        let db = soso_library_db::Library::open(None).unwrap();
        let raw = json!({"duration":"200","syncedLyrics":"[00:10]A\n[00:20]B\n[00:30]C\n[00:40]D"});
        for (duration, start) in [(200., 10.), (210., 20.)] {
            let key = cache_key("Song", "Artist", Some(duration));
            assert!(db.cached_lyrics(&key).unwrap().is_none());
            let lines = parse_result(&raw, Some(duration)).unwrap();
            db.write_provider_data(
                "library:storeLyrics",
                &json!({"key":key,"lines":lines,"synced":true}),
            )
            .unwrap();
            assert_eq!(db.cached_lyrics(&key).unwrap().unwrap()[0]["time"], start);
        }
        assert!(db
            .cached_lyrics(&cache_key("Song (Live)", "Artist", Some(200.)))
            .unwrap()
            .is_none());
        assert!(db
            .cached_lyrics(&cache_key("Song", "Artist", None))
            .unwrap()
            .is_none());
        assert_eq!(
            db.cached_lyrics(&cache_key("Song", "Artist", Some(200.)))
                .unwrap()
                .unwrap()[0]["time"],
            10.
        );
    }
    #[test]
    fn recording_boundaries() {
        assert_eq!(
            cache_key(" SONG ", " Artist ", Some(200.1)),
            r#"["lyrics-v4","artist","song",200]"#
        );
        assert_ne!(
            cache_key("song", "artist", Some(200.)),
            cache_key("song", "artist", Some(210.))
        );
        assert_ne!(
            cache_key("song", "artist", None),
            cache_key("song (Live)", "artist", None)
        );
        let mut v = json!({"trackName":"Я","artistName":"Группа","duration":"200","syncedLyrics":"[00:10]A\n[00:20]B\n[00:30]C\n[00:40]D"});
        assert!(rank(&v, "Я", "Группа", Some(200.)) >= 500);
        assert_eq!(rank(&v, "Другая", "Группа", Some(200.)), -999);
        assert_eq!(parse_result(&v, Some(210.)).unwrap()[0].timing.time, 20.);
        assert!(parse_result(&v, Some(235.)).is_none());
        v["plainLyrics"] = json!("first\nsecond");
        assert_eq!(parse_result(&v, Some(235.)).unwrap()[0].timing.time, -1.);
    }
}
