use crate::{desktop::MAIN, runtime::emit};
use futures_util::future::{BoxFuture, FutureExt, Shared};
use reqwest::{header::HeaderMap, Client, StatusCode};
use serde::Deserialize;
use serde_json::{json, Value};
use soso_compute_core::app_release::{app_update_backoff, assess, Release};
use std::{
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const REPOSITORY: &str = "https://api.github.com/repos/CatJAM223/SoSo-Music";
const RELEASES: &str = "https://api.github.com/repos/CatJAM223/SoSo-Music/releases/latest";
const RELEASE_PAGE: &str = "https://github.com/CatJAM223/SoSo-Music/releases/tag/";
const POLL_MS: u64 = 90_000;
const NETWORK_ERROR: &str =
    "Не удалось проверить обновления. Проверьте соединение и попробуйте снова.";

type Pending = Shared<BoxFuture<'static, Value>>;

#[derive(Default)]
struct State {
    sequence: u64,
    pending: Option<Pending>,
    available: Value,
}

pub struct Updates {
    client: Client,
    state: Mutex<State>,
}

impl Updates {
    pub fn new() -> reqwest::Result<Self> {
        Ok(Self {
            client: Client::builder()
                .user_agent(concat!("SoSo-Music/", env!("CARGO_PKG_VERSION")))
                .timeout(Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            state: Mutex::new(State::default()),
        })
    }

    pub fn available(&self) -> Value {
        self.state.lock().unwrap().available.clone()
    }

    pub async fn check(&self, app: &AppHandle) -> Value {
        self.check_with(
            || request_release(self.client.clone()),
            |result| emit(app, MAIN, "app:updateAvailable", json!([result])),
        )
        .await
    }

    async fn check_with<F: std::future::Future<Output = Option<Value>> + Send + 'static>(
        &self,
        fetch: impl FnOnce() -> F,
        publish_update: impl FnOnce(&Value),
    ) -> Value {
        let (sequence, pending) = {
            let mut state = self.state.lock().unwrap();
            if let Some(pending) = &state.pending {
                (state.sequence, pending.clone())
            } else {
                let request = fetch();
                let pending = async move {
                    tokio::time::timeout(Duration::from_secs(15), request)
                        .await
                        .ok()
                        .flatten()
                        .unwrap_or_else(|| status("error", NETWORK_ERROR))
                }
                .boxed()
                .shared();
                state.sequence += 1;
                state.pending = Some(pending.clone());
                (state.sequence, pending)
            }
        };
        let result = pending.await;
        let publish = {
            let mut state = self.state.lock().unwrap();
            if sequence != state.sequence || state.pending.take().is_none() {
                false
            } else if result["status"] == "available" {
                let changed = state.available["latestVersion"] != result["latestVersion"];
                state.available = result.clone();
                changed
            } else {
                if result["status"] != "error" {
                    state.available = Value::Null;
                }
                false
            }
        };
        if publish {
            publish_update(&result);
        }
        result
    }

    pub fn monitor(app: AppHandle) {
        tauri::async_runtime::spawn(async move {
            let mut delay = 5_000;
            let mut failures = 0u32;
            loop {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                let result = app.state::<Self>().check(&app).await;
                if result["status"] == "error" {
                    failures = failures.saturating_add(1);
                    delay = app_update_backoff(
                        failures,
                        POLL_MS as f64,
                        result["retryAfterMs"].as_f64().unwrap_or_default(),
                    ) as u64;
                } else {
                    failures = 0;
                    delay = POLL_MS;
                }
            }
        });
    }
}

fn status(kind: &str, message: impl Into<String>) -> Value {
    json!({"status": kind, "currentVersion": VERSION, "message": message.into()})
}

fn retry_after(headers: &HeaderMap, now: SystemTime) -> u64 {
    let seconds = |name| headers.get(name)?.to_str().ok()?.parse::<u64>().ok();
    let now = now.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    let reset = seconds("x-ratelimit-reset").map_or(900, |reset| reset.saturating_sub(now));
    reset
        .max(seconds("retry-after").unwrap_or(0))
        .clamp(90, 3_600)
        * 1000
}

#[derive(Deserialize)]
struct Entry {
    #[serde(default)]
    tag_name: String,
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

async fn request_release(client: Client) -> Option<Value> {
    let get = |url| {
        client
            .get(url)
            .header("accept", "application/vnd.github+json")
            .header("x-github-api-version", "2026-03-10")
    };
    let mut response = get(RELEASES).send().await.ok()?;
    match response.status() {
        StatusCode::NOT_FOUND => {
            if !get(REPOSITORY).send().await.ok()?.status().is_success() {
                return Some(status(
                    "error",
                    "Репозиторий недоступен. Проверьте соединение и публичный доступ на GitHub.",
                ));
            }
            return Some(status(
                "no-release",
                "В репозитории пока нет опубликованных релизов.",
            ));
        }
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS => {
            let mut result = status(
                "error",
                "GitHub временно ограничил запросы. Попробуйте позже.",
            );
            result["retryAfterMs"] = json!(retry_after(response.headers(), SystemTime::now()));
            return Some(result);
        }
        status if !status.is_success() => return None,
        _ => {}
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return None;
        }
        bytes.extend(chunk);
    }
    serde_json::from_slice(&bytes).ok().map(release_status)
}

fn release_status(entry: Entry) -> Value {
    let notes = entry.body.unwrap_or_default();
    let body = &notes[..notes.floor_char_boundary(64 * 1024)];
    let tag = if entry.tag_name.len() <= 128 {
        &entry.tag_name
    } else {
        ""
    };
    match assess(entry.draft || entry.prerelease, VERSION, tag, body) {
        Release::Unstable => status("no-release", "Стабильный релиз пока не опубликован."),
        Release::Invalid => status(
            "error",
            "Не удалось определить версию релиза. Используйте тег вида v3.0.0.",
        ),
        Release::Current(version) => {
            let mut result = status("up-to-date", "Установлена актуальная версия.");
            result["latestVersion"] = json!(version);
            result
        }
        Release::Available(version, highlights) => {
            let mut result = status("available", format!("Доступна версия {version}."));
            result["latestVersion"] = json!(version);
            result["releaseUrl"] = json!(format!("{RELEASE_PAGE}{tag}"));
            if let Some((summary, changes)) = highlights {
                result["releaseHighlights"] = json!({ "summary": summary, "changes": changes });
            }
            result
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_stable_releases_and_bounds_rate_limit_backoff() {
        let entry = serde_json::from_value(
            json!({"tag_name": "v9.0.0", "body": "## Главное\nТекст\n- Детали"}),
        )
        .unwrap();
        let release = release_status(entry);
        assert_eq!(release["status"], "available");
        assert_eq!(release["releaseUrl"], format!("{RELEASE_PAGE}v9.0.0"));
        assert_eq!(release["releaseHighlights"]["changes"][0], "Детали");
        assert_eq!(retry_after(&HeaderMap::new(), UNIX_EPOCH), 900_000);
        let mut headers = HeaderMap::new();
        headers.insert("retry-after", "99999".parse().unwrap());
        assert_eq!(retry_after(&headers, UNIX_EPOCH), 3_600_000);
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[tokio::test]
    async fn concurrent_checks_publish_once_and_preserve_known_release_through_failure() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let updates = Updates::new().unwrap();
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let fetch = || {
            calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            async {
                tokio::task::yield_now().await;
                Some(json!({"status":"available","latestVersion":"99.0.0"}))
            }
        };
        let published = std::sync::atomic::AtomicUsize::new(0);
        let publish = |_: &Value| {
            published.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        };
        let (first, second) = tokio::join!(
            updates.check_with(fetch, publish),
            updates.check_with(fetch, publish)
        );
        assert_eq!(first, second);
        assert_eq!(calls.load(std::sync::atomic::Ordering::Relaxed), 1);
        updates.check_with(fetch, publish).await;
        assert_eq!(published.load(std::sync::atomic::Ordering::Relaxed), 1);
        assert_eq!(
            updates.check_with(|| async { None }, publish).await["status"],
            "error"
        );
        assert_eq!(updates.available(), first);
        updates
            .check_with(|| async { Some(json!({"status":"up-to-date"})) }, publish)
            .await;
        assert!(updates.available().is_null());
    }
    #[test]
    fn filters_unstable_releases_and_honors_bounded_retry_delays() {
        assert_eq!(RELEASES, format!("{REPOSITORY}/releases/latest"));
        for (entry, expected) in [
            (json!({"tag_name":VERSION}), "up-to-date"),
            (json!({"tag_name":"v0.1.0"}), "up-to-date"),
            (json!({"tag_name":"v99.0.0","draft":true}), "no-release"),
            (
                json!({"tag_name":"v99.0.0","prerelease":true}),
                "no-release",
            ),
            (json!({"tag_name":"invalid"}), "error"),
        ] {
            assert_eq!(
                release_status(serde_json::from_value(entry).unwrap())["status"],
                expected
            );
        }
        assert_eq!(app_update_backoff(1, POLL_MS as f64, 0.0), 180000.0);
        assert_eq!(app_update_backoff(20, POLL_MS as f64, 0.0), 900000.0);
        assert_eq!(app_update_backoff(1, POLL_MS as f64, 1200000.0), 1200000.0);
    }
}
