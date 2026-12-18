use crate::{
    desktop::{restore, MAIN},
    runtime::emit,
};
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode, Uri},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Router,
};
use base64::{
    engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD},
    Engine,
};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Url};
use tokio::net::TcpListener;
use uuid::Uuid;

const PORT: u16 = 47836;
const LINK_LIMIT: usize = 4096;
const PAGE: &str = include_str!("listen.html");

#[derive(Clone)]
struct Track {
    id: String,
    source: String,
    title: String,
    artist: String,
    duration: f64,
    cover: String,
}

fn artwork(value: &str, source: &str) -> Option<String> {
    let url = Url::parse(value).ok()?;
    if value.len() > 1024
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let host = url.host_str()?;
    let safe = if source == "youtube" {
        matches!(host, "i.ytimg.com" | "img.youtube.com" | "yt3.ggpht.com")
            || host
                .strip_suffix(".googleusercontent.com")
                .is_some_and(|alias| {
                    matches!(alias, "yt3" | "yt4")
                        || alias.strip_prefix("lh").is_some_and(|number| {
                            !number.is_empty() && number.bytes().all(|n| n.is_ascii_digit())
                        })
                })
    } else {
        matches!(host, "i1.sndcdn.com" | "i2.sndcdn.com")
    };
    safe.then(|| url.into())
}

fn truncate(input: &str, units: usize) -> String {
    let mut remaining = units;
    input
        .chars()
        .take_while(|character| {
            if remaining < character.len_utf16() {
                return false;
            }
            remaining -= character.len_utf16();
            true
        })
        .collect()
}

impl Track {
    fn from_query(query: &str) -> Option<Self> {
        let fields: Vec<_> = url::form_urlencoded::parse(query.as_bytes()).collect();
        let get = |name: &str| {
            fields
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_ref())
        };
        let id = get("id")?;
        let source = get("source")?;
        let valid = match source {
            "youtube" => id.strip_prefix("yt_").is_some_and(|id| {
                id.len() == 11
                    && id
                        .bytes()
                        .all(|n| n.is_ascii_alphanumeric() || matches!(n, b'_' | b'-'))
            }),
            "soundcloud" => {
                let id = id.strip_prefix("sc_").unwrap_or(id);
                (1..=20).contains(&id.len()) && id.bytes().all(|n| n.is_ascii_digit())
            }
            _ => false,
        };
        if !valid {
            return None;
        }
        let names = get("names")
            .filter(|value| value.len() <= 1200)
            .and_then(|value| URL_SAFE_NO_PAD.decode(value).ok())
            .and_then(|bytes| serde_json::from_slice::<[String; 2]>(&bytes).ok());
        let name = |index: usize, field: &str, fallback: &str, limit: usize| {
            let value = names
                .as_ref()
                .map(|names: &[String; 2]| names[index].as_str())
                .filter(|value| !value.is_empty())
                .or_else(|| get(field).filter(|value| !value.is_empty()));
            truncate(value.unwrap_or(fallback), limit)
        };
        let duration = get("duration")
            .and_then(|value| value.trim().parse::<f64>().ok())
            .filter(|duration| *duration > 0.0 && *duration < 86400.0)
            .unwrap_or(180.0);
        let cover = get("cover")
            .and_then(|value| artwork(value, source))
            .unwrap_or_else(|| {
                if source == "youtube" {
                    format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", &id[3..])
                } else {
                    String::new()
                }
            });
        Some(Self {
            id: id.into(),
            source: source.into(),
            title: name(0, "title", "Трек из Discord", 120),
            artist: name(1, "artist", "Исполнитель", 100),
            duration,
            cover,
        })
    }

    fn from_link(url: &Url) -> Option<Self> {
        if url.as_str().len() > LINK_LIMIT
            || url.scheme() != "sosomusic"
            || url.host_str() != Some("listen")
            || !matches!(url.path(), "" | "/")
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return None;
        }
        Self::from_query(url.query()?)
    }

    fn event(self) -> Value {
        json!({
            "id": self.id, "source": self.source, "title": self.title,
            "artist": {"name": self.artist},
            "album": {"title": "", "cover": self.cover, "cover_small": self.cover,
                "cover_medium": self.cover, "cover_big": self.cover, "cover_xl": self.cover},
            "cover_url": self.cover, "preview": "", "duration": self.duration,
        })
    }

    fn direct_link(&self) -> String {
        self.bounded_link(Url::parse("sosomusic://listen").unwrap())
    }

    fn bounded_link(&self, mut url: Url) -> String {
        // All fields are normalized here; preserve the Discord URL limit when re-encoding names.
        url.query_pairs_mut()
            .append_pair("id", &self.id)
            .append_pair("source", &self.source)
            .append_pair("duration", &self.duration.round().to_string());
        let base = url.clone();
        if !self.cover.is_empty() {
            url.query_pairs_mut().append_pair("cover", &self.cover);
        }
        let with_cover = url.clone();
        url.query_pairs_mut()
            .append_pair("title", &self.title)
            .append_pair("artist", &self.artist);
        if url.as_str().len() <= 512 {
            return url.into();
        }
        let base = if with_cover.as_str().len() <= 480 {
            with_cover
        } else {
            base
        };
        let mut names = [self.title.as_str(), self.artist.as_str()];
        loop {
            url = base.clone();
            let compact = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&names).unwrap());
            url.query_pairs_mut().append_pair("names", &compact);
            if url.as_str().len() <= 512 {
                return url.into();
            }
            let longer = usize::from(names[1].len() > names[0].len());
            names[longer] = names[longer]
                .char_indices()
                .last()
                .map_or("", |(position, _)| &names[longer][..position]);
        }
    }
}

pub fn activity_link(value: &Value, direct: bool, origin: Option<&str>) -> Option<String> {
    let url = if direct {
        "sosomusic://listen".parse().ok()?
    } else {
        Url::parse(origin?).ok()?.join("/listen").ok()?
    };
    let id = value["trackId"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| value["trackId"].as_u64().map(|id| id.to_string()))?;
    let source = value["source"].as_str()?;
    let cover = value["coverUrl"].as_str().unwrap_or_default();
    let duration = value["duration"]
        .as_f64()
        .unwrap_or(180.0)
        .round()
        .to_string();
    let title = truncate(value["title"].as_str().unwrap_or_default(), 120);
    let artist = truncate(value["artist"].as_str().unwrap_or_default(), 100);
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("id", &id)
        .append_pair("source", source)
        .append_pair("duration", &duration)
        .append_pair("cover", cover)
        .append_pair("title", &title)
        .append_pair("artist", &artist)
        .finish();
    let mut track = Track::from_query(&query)?;
    track.cover = artwork(cover, source).unwrap_or_default();
    Some(track.bounded_link(url))
}

#[derive(Default)]
struct Delivery {
    ready: bool,
    pending: Option<Track>,
}

#[derive(Clone)]
pub struct Listen {
    deliver: Arc<dyn Fn(Value) + Send + Sync>,
    delivery: Arc<Mutex<Delivery>>,
}

impl Listen {
    pub fn new(app: AppHandle) -> Self {
        Self {
            deliver: Arc::new(move |track| {
                restore(&app);
                emit(&app, MAIN, "listen:track", json!([track]));
            }),
            delivery: Arc::default(),
        }
    }

    fn send(&self, track: Track) {
        let mut delivery = self.delivery.lock().unwrap();
        if delivery.ready {
            (self.deliver)(track.event());
        } else {
            delivery.pending = Some(track);
        }
    }

    pub fn ready(&self) {
        let mut delivery = self.delivery.lock().unwrap();
        delivery.ready = true;
        if let Some(track) = delivery.pending.take() {
            (self.deliver)(track.event());
        }
    }

    pub fn open(&self, urls: &[Url]) {
        if let Some(track) = urls.iter().take(16).find_map(Track::from_link) {
            self.send(track);
        }
    }

    pub async fn serve(&self) -> Option<String> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, PORT))
            .await
            .ok()?;
        let host = listener.local_addr().ok()?.to_string();
        let origin = format!("http://{host}");
        let router = Router::new()
            .route("/listen", get(page))
            .route("/play/{token}", post(play))
            .with_state(Server {
                listen: self.clone(),
                host,
                origin: origin.clone(),
                tokens: Arc::default(),
            });
        tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        Some(origin)
    }
}

struct LinkToken {
    key: String,
    expires: Instant,
    track: Track,
}

#[derive(Clone)]
struct Server {
    listen: Listen,
    host: String,
    origin: String,
    tokens: Arc<Mutex<VecDeque<LinkToken>>>,
}

fn value<'a>(headers: &'a HeaderMap, key: &str) -> &'a str {
    headers
        .get(key)
        .and_then(|item| item.to_str().ok())
        .unwrap_or_default()
}

fn navigation(headers: &HeaderMap) -> bool {
    let purpose = [value(headers, "sec-purpose"), value(headers, "purpose")]
        .join(" ")
        .to_ascii_lowercase();
    value(headers, "sec-fetch-user") == "?1"
        && value(headers, "sec-fetch-mode") == "navigate"
        && value(headers, "sec-fetch-dest") == "document"
        && !purpose.contains("prefetch")
        && !purpose.contains("prerender")
}

fn escaped(value: &str) -> String {
    let mut escaped = String::new();
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            _ => escaped.push(character),
        }
    }
    escaped
}

async fn page(State(server): State<Server>, headers: HeaderMap, uri: Uri) -> Response {
    if value(&headers, "host") != server.host {
        return StatusCode::FORBIDDEN.into_response();
    }
    let track = uri
        .path_and_query()
        .filter(|query| query.as_str().len() <= LINK_LIMIT)
        .and_then(|query| query.query())
        .and_then(Track::from_query);
    let Some(track) = track else {
        return (StatusCode::BAD_REQUEST, "Некорректный трек").into_response();
    };
    let token = Uuid::new_v4().simple().to_string();
    let nonce = STANDARD_NO_PAD.encode(Uuid::new_v4().as_bytes());
    let automatic = navigation(&headers);
    let title = escaped(&track.title);
    let artist = escaped(&track.artist);
    let direct = escaped(&track.direct_link());
    let mut body = String::new();
    for (index, part) in PAGE.split("@@").enumerate() {
        let text = if index % 2 == 0 {
            part
        } else {
            match part {
                "nonce" => &nonce,
                "token" => &token,
                "title" => &title,
                "artist" => &artist,
                "direct" => &direct,
                "hidden" if automatic => " hidden",
                "hidden" => "",
                "automatic" if automatic => "true",
                "automatic" => "false",
                "status" if automatic => "Открываем трек в SoSo Music…",
                "status" => "Трек откроется в запущенном плеере.",
                _ => unreachable!("unknown listen page field"),
            }
        };
        body.push_str(text);
    }
    {
        let now = Instant::now();
        let mut tokens = server.tokens.lock().unwrap();
        tokens.retain(|entry| entry.expires > now);
        if tokens.len() == 32 {
            tokens.pop_front();
        }
        tokens.push_back(LinkToken {
            key: token,
            expires: now + Duration::from_secs(120),
            track,
        });
    }
    let policy = format!("default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    (
        [
            (header::CONTENT_SECURITY_POLICY, policy.as_str()),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::REFERRER_POLICY, "no-referrer"),
        ],
        Html(body),
    )
        .into_response()
}

async fn play(
    State(server): State<Server>,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> StatusCode {
    if value(&headers, "host") != server.host
        || value(&headers, "origin") != server.origin
        || value(&headers, "x-soso-listen") != "1"
    {
        return StatusCode::FORBIDDEN;
    }
    let track = {
        let mut tokens = server.tokens.lock().unwrap();
        let now = Instant::now();
        tokens.retain(|entry| entry.expires > now);
        tokens
            .iter()
            .position(|entry| entry.key == token)
            .and_then(|index| tokens.remove(index))
            .map(|entry| entry.track)
    };
    if let Some(track) = track {
        server.listen.send(track);
        StatusCode::NO_CONTENT
    } else {
        StatusCode::GONE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_only_supported_provider_ids_and_artwork() {
        let track = Track::from_link(&Url::parse("sosomusic://listen?id=yt_Qz4AXDLfR0A&source=youtube&title=%3Cimg%3E&cover=https%3A%2F%2Fexample.org%2Fcover").unwrap()).unwrap();
        assert_eq!(escaped(&track.title), "&lt;img&gt;");
        assert_eq!(
            track.cover,
            "https://i.ytimg.com/vi/Qz4AXDLfR0A/hqdefault.jpg"
        );
        assert!(Track::from_link(
            &Url::parse("sosomusic://listen?id=../x&source=soundcloud").unwrap()
        )
        .is_none());
        assert!(Track::from_link(
            &Url::parse("sosomusic://listen@elsewhere?id=1&source=soundcloud").unwrap()
        )
        .is_none());
        let parsed = Track::from_link(&Url::parse(&track.direct_link()).unwrap()).unwrap();
        assert_eq!(parsed.title, track.title);
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[test]
    fn provider_artwork_round_trips_through_both_link_types() {
        for (source, id, cover) in [
            ("youtube", "yt_W0LiTBNjJ_o", "https://yt3.ggpht.com/example"),
            (
                "soundcloud",
                "sc_123",
                "https://i1.sndcdn.com/artworks-example.jpg",
            ),
        ] {
            let data = json!({"trackId":id,"source":source,"coverUrl":cover,"title":"Музыка","artist":"Автор"});
            for direct in [true, false] {
                let url = Url::parse(
                    &activity_link(&data, direct, Some("http://127.0.0.1:1234")).unwrap(),
                )
                .unwrap();
                let track = Track::from_query(url.query().unwrap()).unwrap();
                assert_eq!(track.cover, cover);
                assert_eq!(track.title, "Музыка");
            }
        }
    }
    #[test]
    fn handoff_requires_visible_navigation_intent_and_valid_provider_links() {
        let mut h = HeaderMap::new();
        for (key, value) in [
            ("sec-fetch-user", "?1"),
            ("sec-fetch-mode", "navigate"),
            ("sec-fetch-dest", "document"),
        ] {
            assert!(!navigation(&h));
            h.insert(key, value.parse().unwrap());
        }
        assert!(navigation(&h));
        for (name, value) in [
            ("purpose", "prefetch"),
            ("sec-purpose", "prerender"),
            ("sec-fetch-dest", "iframe"),
        ] {
            let mut changed = h.clone();
            changed.insert(name, value.parse().unwrap());
            assert!(!navigation(&changed));
        }
        for id in ["yt_W0LiTBNjJ_o", "sc_123"] {
            let source = if id.starts_with("yt_") {
                "youtube"
            } else {
                "soundcloud"
            };
            let input = json!({"trackId":id,"source":source,"title":"Песня".repeat(35),"artist":"Исполнитель","coverUrl":"https://example.test/hidden","url":"secret"});
            let link = activity_link(&input, true, None).unwrap();
            assert!(
                link.len() <= LINK_LIMIT && !link.contains("secret") && !link.contains("hidden")
            );
            assert!(Track::from_link(&Url::parse(&link).unwrap()).is_some());
            assert!(activity_link(&input, false, None).is_none());
        }
    }
    #[tokio::test]
    async fn loopback_handoff_obeys_origin_expires_and_delivers_only_once_after_ready() {
        let received = Arc::new(Mutex::new(Vec::new()));
        let out = received.clone();
        let server = Server {
            listen: Listen {
                deliver: Arc::new(move |track| out.lock().unwrap().push(track)),
                delivery: Arc::default(),
            },
            host: "127.0.0.1:1234".into(),
            origin: "http://127.0.0.1:1234".into(),
            tokens: Arc::default(),
        };
        let mut headers = HeaderMap::new();
        headers.insert("host", server.host.parse().unwrap());
        let uri: Uri = "/listen?id=yt_W0LiTBNjJ_o&source=youtube&title=Music"
            .parse()
            .unwrap();
        for expired in [true, false] {
            let response = page(State(server.clone()), headers.clone(), uri.clone()).await;
            assert_eq!(response.status(), StatusCode::OK);
            let key = {
                let mut tokens = server.tokens.lock().unwrap();
                let entry = tokens.back_mut().unwrap();
                if expired {
                    entry.expires = Instant::now();
                }
                entry.key.clone()
            };
            assert_eq!(
                play(State(server.clone()), headers.clone(), Path(key.clone())).await,
                StatusCode::FORBIDDEN
            );
            let mut approved = headers.clone();
            approved.insert("origin", server.origin.parse().unwrap());
            approved.insert("x-soso-listen", "1".parse().unwrap());
            let result = play(State(server.clone()), approved.clone(), Path(key.clone())).await;
            assert_eq!(
                result,
                if expired {
                    StatusCode::GONE
                } else {
                    StatusCode::NO_CONTENT
                }
            );
            assert_eq!(
                play(State(server.clone()), approved, Path(key)).await,
                StatusCode::GONE
            );
        }
        assert!(received.lock().unwrap().is_empty());
        server.listen.ready();
        server.listen.ready();
        assert_eq!(received.lock().unwrap().len(), 1);
    }
}
