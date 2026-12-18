use super::{domain, provider_host, soundcloud_host, youtube_media};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{header, Client, Method, Url};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Provider {
    SoundCloud,
    YouTube,
}

fn provider(url: &Url) -> Option<Provider> {
    let host = provider_host(url)?;
    if soundcloud_host(host) {
        Some(Provider::SoundCloud)
    } else if domain(host, "youtube.com") || youtube_media(url) {
        Some(Provider::YouTube)
    } else {
        None
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Redirect {
    Error,
    Follow,
    Manual,
}

#[derive(Deserialize)]
pub struct ProviderRequest {
    url: Url,
    method: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
    redirect: Redirect,
}

fn request_headers(values: Vec<(String, String)>) -> Result<header::HeaderMap, &'static str> {
    let mut headers = header::HeaderMap::new();
    if values.len() > 64
        || values
            .iter()
            .map(|(key, value)| key.len() + value.len())
            .sum::<usize>()
            > 48 * 1024
    {
        return Err("Provider request headers are too large");
    }
    for (name, value) in values {
        let name =
            header::HeaderName::try_from(name).map_err(|_| "Invalid provider request header")?;
        if matches!(
            name,
            header::HOST
                | header::CONTENT_LENGTH
                | header::TRANSFER_ENCODING
                | header::CONNECTION
                | header::PROXY_AUTHORIZATION
        ) {
            continue;
        }
        let value =
            header::HeaderValue::try_from(value).map_err(|_| "Invalid provider request header")?;
        headers.append(name, value);
    }
    headers.insert(
        header::ACCEPT_ENCODING,
        header::HeaderValue::from_static("identity"),
    );
    Ok(headers)
}

fn strip_credentials(headers: &mut header::HeaderMap) {
    for name in [
        "authorization",
        "cookie",
        "x-goog-authuser",
        "x-goog-visitor-id",
    ] {
        headers.remove(name);
    }
}

fn response_prefix(url: &Url, headers: &header::HeaderMap) -> Option<usize> {
    if !youtube_media(url) {
        return None;
    }
    headers
        .get(header::RANGE)?
        .to_str()
        .ok()?
        .strip_prefix("bytes=0-")?
        .parse::<usize>()
        .ok()?
        .checked_add(1)
        .filter(|length| *length <= 256 * 1024)
}

pub async fn fetch(client: &Client, request: ProviderRequest) -> Result<Value, &'static str> {
    let ProviderRequest {
        mut url,
        method,
        headers,
        mut body,
        redirect,
    } = request;
    let source = provider(&url).ok_or("Unsupported provider URL")?;
    let mut method = match method.as_str() {
        "GET" => Method::GET,
        "HEAD" => Method::HEAD,
        "POST" if source == Provider::YouTube && !youtube_media(&url) => Method::POST,
        _ => return Err("Unsupported provider request method"),
    };
    if body
        .as_ref()
        .is_some_and(|body| body.len() > MAX_REQUEST_BYTES || method != Method::POST)
    {
        return Err("Invalid provider request body");
    }
    let mut headers = request_headers(headers)?;
    if source != Provider::YouTube
        || !matches!(
            url.host_str(),
            Some("www.youtube.com" | "music.youtube.com")
        )
    {
        strip_credentials(&mut headers);
    }

    for hop in 0..=5 {
        let mut builder = client
            .request(method.clone(), url.clone())
            .headers(headers.clone())
            .timeout(Duration::from_secs(14));
        if let Some(body) = &body {
            builder = builder.body(body.clone());
        }
        let mut response = builder.send().await.map_err(transport_error)?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) && !matches!(redirect, Redirect::Manual) {
            let location = response.headers().get(header::LOCATION);
            if matches!(redirect, Redirect::Error) || hop == 5 {
                return Err("Provider redirect rejected");
            }
            if let Some(location) = location {
                let next = url
                    .join(location.to_str().map_err(|_| "Invalid provider redirect")?)
                    .ok()
                    .filter(|next| provider(next) == Some(source))
                    .ok_or("Provider redirect rejected")?;
                if next.origin() != url.origin() {
                    strip_credentials(&mut headers);
                }
                if method == Method::POST && matches!(status, 301 | 302 | 303) {
                    method = Method::GET;
                    body = None;
                    headers.remove(header::CONTENT_TYPE);
                }
                url = next;
                continue;
            }
        }

        let response_headers: Vec<_> = response
            .headers()
            .iter()
            .filter_map(|(name, value)| {
                value
                    .to_str()
                    .ok()
                    .map(|value| (name.as_str().to_owned(), value.to_owned()))
            })
            .collect();
        let mut bytes = Vec::new();
        if method != Method::HEAD && !matches!(status, 204 | 205 | 304) {
            let prefix = response_prefix(&url, &headers);
            while let Some(chunk) = response.chunk().await.map_err(transport_error)? {
                let length =
                    prefix.map_or(chunk.len(), |limit| (limit - bytes.len()).min(chunk.len()));
                if bytes.len() + length > MAX_BODY_BYTES {
                    return Err("Provider response exceeds size limit");
                }
                bytes.extend_from_slice(&chunk[..length]);
                if prefix == Some(bytes.len()) {
                    break;
                }
            }
        }
        return Ok(json!({
            "status":status, "headers":response_headers, "url":url.as_str(),
            "redirected":hop > 0, "body":STANDARD.encode(bytes)
        }));
    }
    Err("Provider redirect rejected")
}

fn transport_error(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "STREAM_REQUEST_TIMEOUT"
    } else {
        "STREAM_NETWORK_UNAVAILABLE"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn soundcloud_delivery_and_api_agree_on_allowed_hosts() {
        for host in [
            "api-v2.soundcloud.com",
            "cf-media.sndcdn.com",
            "playback.media-streaming.soundcloud.cloud",
            "soundcloud.com",
            "sndcdn.com",
            "soundcloud.cloud",
        ] {
            let url = Url::parse(&format!("https://{host}/audio")).unwrap();
            assert!(provider(&url) == Some(Provider::SoundCloud), "{host}");
            assert_eq!(super::super::provider(&url), Some("https://soundcloud.com"));
        }
        for raw in [
            "https://soundcloud.cloud.evil.test/audio",
            "https://evil.test/?url=soundcloud.com",
            "https://fakesoundcloud.com/audio",
            "file:///soundcloud.com",
            "http://soundcloud.cloud/audio",
            "https://soundcloud.com:8888/audio",
            "https://user@soundcloud.com/audio",
            "invalid",
        ] {
            let url = Url::parse(raw).ok();
            assert!(url.as_ref().and_then(provider).is_none(), "{raw}");
            assert!(
                url.as_ref().and_then(super::super::provider).is_none(),
                "{raw}"
            );
        }
    }

    #[test]
    fn limits_provider_urls_credentials_and_media_prefix() {
        let video = Url::parse("https://rr1.googlevideo.com/videoplayback").unwrap();
        assert!(provider(&video) == Some(Provider::YouTube));
        for raw in [
            "http://www.youtube.com",
            "https://www.youtube.com:8888",
            "https://www.youtube.com.invalid",
            "https://www.youtube.com@127.0.0.1",
        ] {
            assert!(provider(&Url::parse(raw).unwrap()).is_none());
        }
        let mut headers = request_headers(vec![
            ("range".into(), "bytes=0-1023".into()),
            ("cookie".into(), "session=test".into()),
        ])
        .unwrap();
        strip_credentials(&mut headers);
        assert!(!headers.contains_key(header::COOKIE));
        assert_eq!(response_prefix(&video, &headers), Some(1024));
    }
}
