mod download;
mod files;
pub mod provider_http;
mod youtube_signature;

use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use reqwest::{Client, Url};
use std::{
    collections::{HashMap, VecDeque},
    io,
    path::Path,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};
use tokio::net::TcpListener;
use uuid::Uuid;

pub(crate) use download::audio_extension;
pub use download::{Destination, Downloads};
pub use files::WALLPAPER_EXTENSIONS;
const MAX_GRANTS: usize = 4096;
const MAX_MANIFEST: usize = 2 * 1024 * 1024;
const SELECTED_HEADERS: [header::HeaderName; 4] = [
    header::CONTENT_TYPE,
    header::CONTENT_LENGTH,
    header::CONTENT_RANGE,
    header::ACCEPT_RANGES,
];

#[derive(Clone)]
pub struct Media(Arc<Inner>);

struct Inner {
    port: u16,
    authority: String,
    dev_origin: Option<String>,
    client: Mutex<Client>,
    remote: Mutex<RemoteGrants>,
    youtube_scripts: youtube_signature::PlayerScripts,
    temporary_downloads: Downloads,
    pub files: files::LocalFiles,
}

#[derive(Default)]
struct RemoteGrants {
    by_id: HashMap<Uuid, Url>,
    by_url: HashMap<Url, Uuid>,
    issued: VecDeque<Uuid>,
}

impl Media {
    pub async fn start(profile: &Path, dev_url: Option<&Url>) -> io::Result<Self> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let address = listener.local_addr()?;
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Mutex::new(Self::build_client()?);
        let media = Self(Arc::new(Inner {
            port: address.port(),
            authority: address.to_string(),
            client,
            dev_origin: dev_url.map(|url| url.origin().ascii_serialization()),
            remote: Mutex::default(),
            youtube_scripts: youtube_signature::PlayerScripts::new(profile),
            temporary_downloads: Downloads::default(),
            files: files::LocalFiles::new(profile),
        }));
        let router = Router::new().fallback(serve).with_state(media.clone());
        tauri::async_runtime::spawn(async move {
            if let Err(error) = axum::serve(listener, router).await {
                eprintln!("SoSo Music media server stopped: {error}");
            }
        });
        Ok(media)
    }

    pub fn port(&self) -> u16 {
        self.0.port
    }

    pub fn files(&self) -> &files::LocalFiles {
        &self.0.files
    }

    pub fn temporary_downloads(&self) -> &Downloads {
        &self.0.temporary_downloads
    }

    pub async fn clear_temporary(&self) {
        self.0
            .temporary_downloads
            .clear_temporary(&self.0.files.temporary)
            .await;
    }

    fn build_client() -> io::Result<Client> {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .read_timeout(Duration::from_secs(25))
            .build()
            .map_err(io::Error::other)
    }

    // Clones share a pool. In-flight requests keep the previous pool until they finish.
    pub fn client(&self) -> Client {
        self.0
            .client
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn recover_network(&self) -> io::Result<()> {
        let fresh = Self::build_client()?;
        *self.0.client.lock().unwrap_or_else(|e| e.into_inner()) = fresh;
        Ok(())
    }

    pub async fn resolve_youtube_tv(&self, input: serde_json::Value) -> Result<String, String> {
        let input = serde_json::from_value(input).map_err(|_| "Invalid YouTube TV request")?;
        self.0
            .youtube_scripts
            .resolve_tv(&self.client(), input)
            .await
            .map_err(str::to_owned)
    }

    pub fn wrap(&self, raw: &str) -> String {
        let Ok(url) = Url::parse(raw) else {
            return raw.to_owned();
        };
        if provider(&url).is_none() {
            return raw.to_owned();
        }
        self.issue(url)
    }

    fn issue(&self, url: Url) -> String {
        let suffix = if playlist_path(&url) { ".m3u8" } else { "" };
        let route = if youtube_media(&url) { "youtube/" } else { "" };
        let Ok(mut grants) = self.0.remote.lock() else {
            return String::new();
        };
        let id = if let Some(id) = grants.by_url.get(&url) {
            *id
        } else {
            if grants.issued.len() >= MAX_GRANTS {
                if let Some(old) = grants
                    .issued
                    .pop_front()
                    .and_then(|id| grants.by_id.remove(&id))
                {
                    grants.by_url.remove(&old);
                }
            }
            let id = Uuid::new_v4();
            grants.issued.push_back(id);
            grants.by_id.insert(id, url.clone());
            grants.by_url.insert(url, id);
            id
        };
        format!("http://{}/stream/{route}{id}{suffix}", self.0.authority)
    }

    fn resolve(&self, path: &str) -> Option<Url> {
        let raw = path.strip_prefix("/stream/")?;
        let youtube_route = raw.strip_prefix("youtube/");
        let raw = youtube_route.unwrap_or(raw);
        let id = raw.strip_suffix(".m3u8").unwrap_or(raw);
        let id = Uuid::parse_str(id).ok()?;
        self.0
            .remote
            .lock()
            .ok()?
            .by_id
            .get(&id)
            .filter(|url| youtube_media(url) == youtube_route.is_some())
            .cloned()
    }

    pub fn unwrap(&self, raw: &str) -> Option<String> {
        let Ok(url) = Url::parse(raw) else {
            return Some(raw.to_owned());
        };
        if url.scheme() != "http"
            || url.host_str() != Some("127.0.0.1")
            || url.port() != Some(self.0.port)
            || !url.path().starts_with("/stream/")
        {
            return Some(raw.to_owned());
        }
        self.resolve(url.path()).map(|url| url.to_string())
    }

    fn origin_allowed(&self, origin: &str) -> bool {
        matches!(
            origin,
            "http://tauri.localhost" | "https://tauri.localhost" | "tauri://localhost"
        ) || self.0.dev_origin.as_deref() == Some(origin)
    }
}

async fn serve(State(media): State<Media>, request: Request) -> Response {
    let method = request.method();
    let headers = request.headers();
    let origin = headers.get(header::ORIGIN);
    let allowed_origin =
        origin.filter(|value| value.to_str().is_ok_and(|text| media.origin_allowed(text)));
    let right_host = headers
        .get(header::HOST)
        .is_some_and(|host| host.as_bytes() == media.0.authority.as_bytes());
    if !right_host
        || (origin.is_some() && allowed_origin.is_none())
        || (headers
            .get("sec-fetch-site")
            .is_some_and(|value| value == "cross-site")
            && allowed_origin.is_none())
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let path = request.uri().path();
    let mut response = match *method {
        Method::OPTIONS if allowed_origin.is_some() => {
            let mut response = StatusCode::NO_CONTENT.into_response();
            let headers = response.headers_mut();
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, HEAD"),
            );
            headers.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("Range"),
            );
            headers.insert(
                "access-control-allow-private-network",
                HeaderValue::from_static("true"),
            );
            response
        }
        Method::HEAD | Method::GET if path.starts_with("/file/") => {
            media.files().serve(path, method, headers).await
        }
        Method::HEAD | Method::GET => {
            if let Some(target) = media.resolve(path) {
                fetch_stream(&media, target, method, headers.get(header::RANGE))
                    .await
                    .unwrap_or_else(|status| status.into_response())
            } else {
                StatusCode::NOT_FOUND.into_response()
            }
        }
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    };
    let headers = response.headers_mut();
    if let Some(origin) = allowed_origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("Content-Range, Accept-Ranges"),
        );
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn domain(host: &str, suffix: &str) -> bool {
    host == suffix
        || host
            .strip_suffix(suffix)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

fn youtube_media(url: &Url) -> bool {
    url.host_str()
        .is_some_and(|host| domain(host, "googlevideo.com"))
}

fn youtube_client_user_agent(client: &str) -> Option<&'static str> {
    static CLIENTS: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
        serde_json::from_str(include_str!(
            "../../../src/desktop/main/services/youtubeDeliveryClients.json"
        ))
        .expect("Valid YouTube delivery clients")
    });
    CLIENTS.get(client).map(String::as_str)
}

fn youtube_user_agent(url: &Url) -> Option<&'static str> {
    if !youtube_media(url) {
        return None;
    }
    let client = url
        .query_pairs()
        .find_map(|(key, value)| (key == "c").then_some(value));
    let client = client.as_deref().or_else(|| {
        let (_, client) = url.path().split_once("/c/")?;
        client.split('/').next()
    })?;
    youtube_client_user_agent(client)
}

fn provider_host(url: &Url) -> Option<&str> {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    url.host_str()
}

fn soundcloud_host(host: &str) -> bool {
    ["soundcloud.com", "soundcloud.cloud", "sndcdn.com"]
        .iter()
        .any(|suffix| domain(host, suffix))
}

fn provider(url: &Url) -> Option<&'static str> {
    let host = provider_host(url)?;
    if soundcloud_host(host) {
        Some("https://soundcloud.com")
    } else if youtube_media(url) {
        Some("https://www.youtube.com")
    } else if ["bcbits.com", "bandcamp.com"]
        .iter()
        .any(|suffix| domain(host, suffix))
    {
        Some("https://bandcamp.com")
    } else {
        None
    }
}

fn playlist_path(url: &Url) -> bool {
    url.path()
        .split('/')
        .any(|part| part.to_ascii_lowercase().ends_with(".m3u8"))
}

async fn fetch_stream(
    media: &Media,
    mut target: Url,
    method: &Method,
    range: Option<&HeaderValue>,
) -> Result<Response, StatusCode> {
    for redirects in 0..=5 {
        let origin = provider(&target).ok_or(StatusCode::FORBIDDEN)?;
        let request = media
            .client()
            .request(method.clone(), target.clone())
            .header(header::ORIGIN, origin)
            .header(header::REFERER, format!("{origin}/"))
            .header(header::ACCEPT_ENCODING, "identity");
        let request = if let Some(user_agent) = youtube_user_agent(&target) {
            request.header(header::USER_AGENT, user_agent)
        } else {
            request
        };
        let request = if let Some(range) = range {
            request.header(header::RANGE, range.clone())
        } else {
            request
        };
        let mut response = request.send().await.map_err(|_| StatusCode::BAD_GATEWAY)?;
        let status = response.status();
        if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
            if redirects == 5 {
                return Err(StatusCode::BAD_GATEWAY);
            }
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or(StatusCode::BAD_GATEWAY)?;
            target = target.join(location).map_err(|_| StatusCode::BAD_GATEWAY)?;
            continue;
        }
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        if status.is_success()
            && *method == Method::GET
            && (playlist_path(&target) || content_type.to_ascii_lowercase().contains("mpegurl"))
        {
            let mut manifest = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|_| StatusCode::BAD_GATEWAY)?
            {
                if manifest.len() + chunk.len() > MAX_MANIFEST {
                    return Err(StatusCode::BAD_GATEWAY);
                }
                manifest.extend_from_slice(&chunk);
            }
            let text = std::str::from_utf8(&manifest).map_err(|_| StatusCode::BAD_GATEWAY)?;
            let playlist = rewrite_manifest(text, &target, |url| media.issue(url))
                .ok_or(StatusCode::BAD_GATEWAY)?;
            return Ok((
                [(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")],
                playlist,
            )
                .into_response());
        }
        let mut builder = Response::builder().status(status);
        for header in SELECTED_HEADERS {
            if let Some(value) = response.headers().get(&header) {
                builder = builder.header(header, value);
            }
        }
        let body = if *method == Method::HEAD {
            Body::empty()
        } else {
            Body::from_stream(response.bytes_stream())
        };
        return builder.body(body).map_err(|_| StatusCode::BAD_GATEWAY);
    }
    Err(StatusCode::BAD_GATEWAY)
}

fn rewrite_manifest(
    text: &str,
    target: &Url,
    mut issue: impl FnMut(Url) -> String,
) -> Option<String> {
    let mut output = String::new();
    let mut issue = |raw: &str| {
        let url = target.join(raw).ok()?;
        provider(&url)?;
        Some(issue(url))
    };
    for entry in text.split('\n').map(str::trim) {
        if !output.is_empty() {
            output.push('\n');
        }
        if !entry.starts_with('#') {
            if !entry.is_empty() {
                output.push_str(&issue(entry)?);
            }
            continue;
        }
        let mut remaining = entry;
        while let Some((before, rest)) = remaining.split_once("URI=\"") {
            let (raw, tail) = rest.split_once('"')?;
            output.push_str(before);
            output.push_str("URI=\"");
            output.push_str(&issue(raw)?);
            output.push('"');
            remaining = tail;
        }
        output.push_str(remaining);
    }
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn youtube_grants_keep_their_source_in_the_loopback_url() {
        let profile = tempfile::tempdir().unwrap();
        let media = Media::start(profile.path(), None).await.unwrap();
        let youtube = "https://rr1.googlevideo.com/videoplayback";
        let grant = media.wrap(youtube);
        media.recover_network().unwrap();
        assert!(grant.contains("/stream/youtube/"));
        assert_eq!(media.unwrap(&grant).as_deref(), Some(youtube));
        assert!(media.unwrap(&grant.replace("/youtube/", "/")).is_none());

        let soundcloud = "https://media.sndcdn.com/audio.m3u8";
        let grant = media.wrap(soundcloud);
        assert_eq!(media.unwrap(&grant).as_deref(), Some(soundcloud));
        let relabeled = grant.replace("/stream/", "/stream/youtube/");
        assert!(media.unwrap(&relabeled).is_none());
    }

    #[test]
    fn playlist_only_grants_provider_media_and_preserves_relative_paths() {
        let source = Url::parse("https://media.sndcdn.com/hls/manifest.m3u8").unwrap();
        let manifest = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n../audio.ts\n";
        assert_eq!(rewrite_manifest(manifest, &source, |url| url.to_string()).unwrap(),
            "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"https://media.sndcdn.com/hls/key\"\nhttps://media.sndcdn.com/audio.ts\n");
        assert!(
            rewrite_manifest("#EXTM3U\nhttp://127.0.0.1/secret", &source, |url| url
                .to_string())
            .is_none()
        );
        for raw in [
            "https://sndcdn.com.attacker.invalid/a",
            "https://user@sndcdn.com/a",
            "https://sndcdn.com:8443/a",
            "http://sndcdn.com/a",
        ] {
            assert!(provider(&Url::parse(raw).unwrap()).is_none());
        }
    }
}
