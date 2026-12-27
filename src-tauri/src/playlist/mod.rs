mod vk;
mod window;
mod yandex;

use encoding_rs::{Encoding, WINDOWS_1251};
use regex::{Captures, Regex};
use reqwest::{header, Client, Method, Url};
use serde::Serialize;
use serde_json::{json, Value};
use std::{sync::LazyLock, time::Duration};
use tauri::WebviewWindow;
use unicode_normalization::UnicodeNormalization;

pub use window::VkImport;

const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36";
const PAGE_LIMIT: usize = 32 * 1024 * 1024;
const MAX_TRACKS: usize = 10_000;

#[derive(Debug)]
struct ImportError {
    code: &'static str,
    message: String,
}

impl ImportError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn invalid() -> Self {
        Self::new(
            "invalid_url",
            "Вставьте полную ссылку на публичный плейлист Яндекс Музыки или VK.",
        )
    }

    fn network() -> Self {
        Self::new(
            "network",
            "Не удалось связаться с площадкой. Проверьте подключение и повторите загрузку.",
        )
    }

    fn result(self) -> Value {
        json!({"success": false, "code": self.code, "error": self.message})
    }
}

type ImportResult<T> = Result<T, ImportError>;

#[derive(Serialize)]
struct Playlist {
    source: &'static str,
    url: String,
    title: String,
    tracks: Vec<Track>,
    #[serde(rename = "coverUrl", skip_serializing_if = "Option::is_none")]
    cover: Option<String>,
}

#[derive(Serialize)]
struct Track {
    id: String,
    title: String,
    artist: String,
    duration: f64,
}

enum Link {
    Vk(vk::Link),
    Yandex(yandex::Link),
}

fn parse(input: &str) -> ImportResult<Link> {
    if input.encode_utf16().count() > 2048 {
        return Err(ImportError::invalid());
    }
    let url = Url::parse(input.trim()).map_err(|_| ImportError::invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err(ImportError::invalid());
    }
    if let Some(link) = yandex::Link::parse(&url) {
        return Ok(Link::Yandex(link));
    }
    vk::Link::parse(&url)
        .map(Link::Vk)
        .ok_or_else(ImportError::invalid)
}

pub async fn read(input: &str, client: &Client) -> Value {
    let http = Http {
        client,
        webview: None,
    };
    let result = match parse(input) {
        Ok(Link::Vk(link)) => vk::read(&link, &http, false).await,
        Ok(Link::Yandex(link)) => yandex::read(&link, &http).await,
        Err(error) => Err(error),
    };
    match result {
        Ok(mut playlist) => {
            if let Some(cover) = playlist.cover.take() {
                playlist.cover = vk::cover(&cover, &http).await;
            }
            json!({"success": true, "data": playlist})
        }
        Err(error) => error.result(),
    }
}

struct Http<'a> {
    client: &'a Client,
    webview: Option<&'a WebviewWindow>,
}

impl Http<'_> {
    fn request(&self, method: Method, url: &Url) -> reqwest::RequestBuilder {
        let mut request = self
            .client
            .request(method, url.clone())
            .header(header::USER_AGENT, USER_AGENT)
            .timeout(Duration::from_secs(15));
        if let Some(window) = self.webview {
            let cookies = window.cookies_for_url(url.clone()).unwrap_or_default();
            let header = cookies
                .iter()
                .filter(|cookie| {
                    !cookie.name().is_empty()
                        && cookie.name().len() + cookie.value().len() <= 8192
                        && cookie
                            .name()
                            .bytes()
                            .all(|byte| byte.is_ascii_graphic() && !matches!(byte, b';' | b'='))
                        && cookie
                            .value()
                            .bytes()
                            .all(|byte| byte.is_ascii_graphic() && byte != b';')
                })
                .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
                .take(64)
                .collect::<Vec<_>>()
                .join("; ");
            if !header.is_empty() && header.len() <= 32768 {
                request = request.header(header::COOKIE, header);
            }
        }
        request
    }
}

trait PlaylistTransport {
    async fn json(
        &self,
        url: &Url,
        fields: Option<String>,
        referer: Option<&Url>,
    ) -> ImportResult<Value>;
}

impl PlaylistTransport for Http<'_> {
    async fn json(
        &self,
        url: &Url,
        fields: Option<String>,
        referer: Option<&Url>,
    ) -> ImportResult<Value> {
        let mut request = self.request(
            if fields.is_some() {
                Method::POST
            } else {
                Method::GET
            },
            url,
        );
        if let Some(fields) = fields {
            request = request
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(fields);
        }
        if let Some(referer) = referer {
            request = request
                .header("X-Requested-With", "XMLHttpRequest")
                .header(header::ORIGIN, url.origin().ascii_serialization())
                .header(header::REFERER, referer.as_str());
        }
        let response = request.send().await.map_err(|_| ImportError::network())?;
        if !response.status().is_success() {
            return Err(
                if matches!(response.status().as_u16(), 401 | 403 | 404)
                    || response.status().is_redirection()
                {
                    ImportError::new(
                        "access",
                        "Площадка не отдала список треков. Проверьте доступ к плейлисту.",
                    )
                } else {
                    ImportError::network()
                },
            );
        }
        let (mime, bytes) = read_bytes(response, PAGE_LIMIT).await?;
        let text = decode(&mime, &bytes, referer.is_some()).ok_or_else(|| {
            ImportError::new(
                "incomplete",
                "Не удалось прочитать кодировку названий треков. Загрузите список заново.",
            )
        })?;
        let text = text.trim_start();
        let stripped = text
            .strip_prefix("<!--")
            .or_else(|| text.strip_prefix("<!json>"))
            .unwrap_or(text);
        serde_json::from_str(stripped).map_err(|_| ImportError::new(
            "access", "Площадка не отдала список треков. Проверьте публичность плейлиста и попробуйте ещё раз.",
        ))
    }
}

async fn read_bytes(
    mut response: reqwest::Response,
    limit: usize,
) -> ImportResult<(String, Vec<u8>)> {
    if response
        .content_length()
        .is_some_and(|size| size > limit as u64)
    {
        return Err(ImportError::new(
            "incomplete",
            "Ответ площадки превышает допустимый размер.",
        ));
    }
    let mime = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let mut buffer = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ImportError::network())? {
        if buffer.len() + chunk.len() > limit {
            return Err(ImportError::new(
                "incomplete",
                "Ответ площадки превышает допустимый размер.",
            ));
        }
        buffer.extend_from_slice(&chunk);
    }
    Ok((mime, buffer))
}

fn decode(mime: &str, bytes: &[u8], allow_1251: bool) -> Option<String> {
    static CHARSET: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)charset\s*=\s*["']?([^;\s"']+)"#).unwrap());
    let declared = CHARSET
        .captures(mime)
        .and_then(|parts| parts.get(1))
        .and_then(|label| Encoding::for_label(label.as_str().as_bytes()));
    if let Some(encoding) = declared {
        if let Some(text) = encoding.decode_without_bom_handling_and_without_replacement(bytes) {
            return Some(text.trim_start_matches('\u{feff}').to_owned());
        }
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some(text.trim_start_matches('\u{feff}').to_owned());
    }
    allow_1251
        .then(|| WINDOWS_1251.decode_without_bom_handling_and_without_replacement(bytes))
        .flatten()
        .map(|text| text.into_owned())
}

fn value_string(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn text(value: &Value) -> String {
    static TAGS: LazyLock<Regex> = LazyLock::new(|| Regex::new("<[^>]*>").unwrap());
    static ENTITIES: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);").unwrap());
    let source = value_string(value).unwrap_or_default();
    let source = TAGS.replace_all(&source, "");
    let source = ENTITIES.replace_all(&source, |parts: &Captures<'_>| {
        let entity = parts[1].to_ascii_lowercase();
        match entity.as_str() {
            "amp" => "&".to_owned(),
            "quot" => "\"".to_owned(),
            "apos" => "'".to_owned(),
            "lt" => "<".to_owned(),
            "gt" => ">".to_owned(),
            "nbsp" => " ".to_owned(),
            number => {
                let result = if let Some(hex) = number.strip_prefix("#x") {
                    u32::from_str_radix(hex, 16).ok()
                } else {
                    number
                        .strip_prefix('#')
                        .and_then(|decimal| decimal.parse().ok())
                };
                result
                    .filter(|value| *value > 0)
                    .and_then(char::from_u32)
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| parts[0].to_owned())
            }
        }
    });
    TAGS.replace_all(&source, "")
        .nfkc()
        .filter(|value| !matches!(value, '\u{200b}'..='\u{200d}' | '\u{feff}'))
        .collect::<String>()
        .trim()
        .to_owned()
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| {
            value
                .as_str()
                .and_then(|text| text.trim().parse::<f64>().ok())
        })
        .filter(|number| number.is_finite())
}

#[cfg(test)]
mod tests;
