mod cipher;
mod cookies;

use crate::{
    desktop::{restore, MAIN},
    runtime::{emit, Runtime},
};
use cookies::AccountCookie;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
    time::Duration,
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tokio::io::AsyncReadExt;
use uuid::Uuid;

pub use cipher::Cipher;

const LOGIN: &str = "youtube-login";
const STORE: &str = "youtube-session";
const TITLE: &str = "YouTube — подключение аккаунта";

#[derive(Default)]
struct Status {
    initialized: bool,
    connected: bool,
    cookies: Vec<AccountCookie>,
    error: Option<String>,
}

pub struct YouTubeAccount {
    profile: PathBuf,
    status: Mutex<Status>,
    transaction: tokio::sync::Mutex<()>,
}

impl YouTubeAccount {
    pub fn new(profile: &Path) -> Self {
        Self {
            profile: profile.join("youtube-account-webview"),
            status: Mutex::default(),
            transaction: tokio::sync::Mutex::new(()),
        }
    }

    pub async fn command(&self, parent: &WebviewWindow, channel: &str) -> Result<Value, String> {
        let app = parent.app_handle();
        let input = if channel == "youtube:importSession" {
            let file = app
                .dialog()
                .file()
                .set_parent(parent)
                .set_title("Подключить сессию YouTube из браузера")
                .add_filter("Сессия YouTube (Netscape или JSON)", &["txt", "json"])
                .blocking_pick_file();
            file.map(|file| file.into_path().map_err(|error| error.to_string()))
                .transpose()?
        } else {
            None
        };
        let _transaction = self.transaction.lock().await;
        if channel != "youtube:disconnectAccount" {
            self.initialize(app).await?;
        }
        match channel {
            "youtube:accountStatus" => {}
            "youtube:connectAccount" => {
                self.error(None);
                self.connect(parent)
                    .map_err(|_| "Окно входа YouTube не загрузилось.")?;
            }
            "youtube:refreshSession" => {
                if let Some(window) = app.get_webview_window(LOGIN) {
                    self.sync(&window).await?;
                }
                let result = app
                    .state::<Runtime>()
                    .request(MAIN, "internal:youtubeRefresh", vec![], vec![])
                    .await?;
                self.error(result["error"].as_str().map(str::to_owned));
            }
            "youtube:importSession" => {
                if let Some(input) = input {
                    if let Err(error) = self.import(app, &input).await {
                        self.error(Some(error));
                    }
                }
            }
            "youtube:disconnectAccount" => {
                self.close_login(app);
                if self.profile.is_dir() {
                    let store = self
                        .open_store(app)
                        .map_err(|_| "Не удалось открыть хранилище сессии YouTube.")?;
                    store
                        .0
                        .clear_all_browsing_data()
                        .map_err(|_| "Не удалось удалить локальную сессию YouTube.")?;
                }
                self.set_cookies(app, Vec::new()).await?;
                self.error(None);
            }
            _ => return Err("Unsupported YouTube account action".into()),
        }
        let status = self.snapshot(app);
        if channel != "youtube:accountStatus" {
            emit(app, MAIN, "youtube:accountChanged", json!([status]));
        }
        Ok(status)
    }

    fn snapshot(&self, app: &AppHandle) -> Value {
        let status = self.status.lock().unwrap();
        let mut payload = json!({"connected":status.connected, "loginOpen":app.get_webview_window(LOGIN).is_some()});
        if let Some(error) = &status.error {
            payload["error"] = json!(error);
        }
        payload
    }

    fn error(&self, error: Option<String>) {
        self.status.lock().unwrap().error = error;
    }

    async fn initialize(&self, app: &AppHandle) -> Result<(), String> {
        if self.status.lock().unwrap().initialized {
            return Ok(());
        }
        if self.profile.is_dir() {
            let store = self
                .open_store(app)
                .map_err(|_| "Не удалось открыть хранилище сессии YouTube.")?;
            self.sync(&store.0).await?;
        }
        self.status.lock().unwrap().initialized = true;
        Ok(())
    }

    fn open_store(&self, app: &AppHandle) -> tauri::Result<PrivateStore> {
        WebviewWindowBuilder::new(
            app,
            STORE,
            WebviewUrl::External(Url::parse("about:blank").unwrap()),
        )
        .data_directory(self.profile.clone())
        .visible(false)
        .skip_taskbar(true)
        .focusable(false)
        .on_navigation(|url| url.as_str() == "about:blank")
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()
        .map(PrivateStore)
    }

    async fn sync(&self, window: &WebviewWindow) -> Result<bool, String> {
        let items = cookies::for_playback(window)
            .map_err(|_| "Не удалось прочитать локальную сессию YouTube.")?;
        self.set_cookies(window.app_handle(), items).await
    }

    async fn set_cookies(
        &self,
        app: &AppHandle,
        items: Vec<AccountCookie>,
    ) -> Result<bool, String> {
        {
            let status = self.status.lock().unwrap();
            if status.cookies == items {
                return Ok(status.connected);
            }
        }
        let connected = app
            .state::<Runtime>()
            .request(MAIN, "internal:youtubeCookies", vec![json!(items)], vec![])
            .await?
            .as_bool()
            .ok_or("Недоступен модуль авторизации YouTube.")?;
        let mut status = self.status.lock().unwrap();
        if status.connected != connected {
            status.error = None;
        }
        status.cookies = items;
        status.connected = connected;
        Ok(connected)
    }

    async fn import(&self, app: &AppHandle, filename: &Path) -> Result<(), String> {
        let file = tokio::fs::File::open(filename)
            .await
            .map_err(|_| "Не удалось прочитать файл сессии YouTube.")?;
        let mut bytes = Vec::new();
        file.take((cookies::MAX_EXPORT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| "Не удалось прочитать файл сессии YouTube.")?;
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| "Не удалось прочитать кодировку файла сессии YouTube.")?;
        let incoming = cookies::parse(text)?;
        self.close_login(app);
        let store = self
            .open_store(app)
            .map_err(|_| "Не удалось открыть хранилище сессии YouTube.")?;
        cookies::replace(&store.0, &incoming)
            .map_err(|_| "Не удалось сохранить cookies YouTube.")?;
        if !self.sync(&store.0).await? {
            return Err("В файле нет действующей авторизации YouTube.".into());
        }
        self.error(None);
        restore(app);
        emit(app, MAIN, "youtube:accountConnected", json!([]));
        Ok(())
    }

    fn close_login(&self, app: &AppHandle) {
        for (label, window) in app.webview_windows() {
            if label == LOGIN || label.starts_with("youtube-login-popup-") {
                let _ = window.destroy();
            }
        }
    }

    fn connect(&self, parent: &WebviewWindow) -> tauri::Result<()> {
        let app = parent.app_handle().clone();
        if let Some(window) = app.get_webview_window(LOGIN) {
            window.show()?;
            window.unminimize()?;
            return window.set_focus();
        }
        let signed_in = self.status.lock().unwrap().connected;
        let sign_in = Arc::new(AtomicBool::new(false));
        let navigation = sign_in.clone();
        let popups = app.clone();
        let popup_sign_in = sign_in.clone();
        let window = WebviewWindowBuilder::new(
            parent.app_handle(),
            LOGIN,
            WebviewUrl::External(Url::parse(cookies::ACCOUNT_URL).unwrap()),
        )
        .parent(parent)?
        .title(TITLE)
        .inner_size(1000.0, 780.0)
        .data_directory(self.profile.clone())
        .on_navigation(move |url| track_sign_in(url, &navigation))
        .on_new_window(move |url, features| {
            if !track_sign_in(&url, &popup_sign_in)
                || popups
                    .webview_windows()
                    .keys()
                    .filter(|label| label.starts_with("youtube-login-popup-"))
                    .count()
                    >= 3
            {
                return NewWindowResponse::Deny;
            }
            let Some(parent) = popups.get_webview_window(LOGIN) else {
                return NewWindowResponse::Deny;
            };
            let label = format!("youtube-login-popup-{}", Uuid::new_v4());
            let sign_in = popup_sign_in.clone();
            let child = WebviewWindowBuilder::new(
                &popups,
                label,
                WebviewUrl::External(Url::parse("about:blank").unwrap()),
            )
            .window_features(features)
            .parent(&parent)
            .and_then(|builder| {
                builder
                    .title(TITLE)
                    .on_navigation(move |url| {
                        url.as_str() == "about:blank" || track_sign_in(url, &sign_in)
                    })
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .build()
            });
            match child {
                Ok(window) => NewWindowResponse::Create { window },
                Err(_) => NewWindowResponse::Deny,
            }
        })
        .build()?;
        let closed = Arc::new(AtomicBool::new(false));
        let closing = closed.clone();
        let on_close = app.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                closing.store(true, Ordering::Release);
                let app = on_close.clone();
                tauri::async_runtime::spawn(async move {
                    let account = app.state::<YouTubeAccount>();
                    let _transaction = account.transaction.lock().await;
                    if app.get_webview_window(LOGIN).is_none() {
                        account.close_login(&app);
                        emit(
                            &app,
                            MAIN,
                            "youtube:accountChanged",
                            json!([account.snapshot(&app)]),
                        );
                    }
                });
            }
        });
        tauri::async_runtime::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(750));
            loop {
                tick.tick().await;
                if closed.load(Ordering::Acquire) {
                    break;
                }
                let account = app.state::<YouTubeAccount>();
                let _transaction = account.transaction.lock().await;
                if closed.load(Ordering::Acquire) {
                    break;
                }
                let old = account.status.lock().unwrap().connected;
                if let Ok(connected) = account.sync(&window).await {
                    if old != connected {
                        emit(
                            &app,
                            MAIN,
                            "youtube:accountChanged",
                            json!([account.snapshot(&app)]),
                        );
                    }
                    let returned = window.url().is_ok_and(|url| {
                        matches!(
                            url.host_str(),
                            Some("www.youtube.com" | "music.youtube.com")
                        )
                    });
                    if connected && returned && (!signed_in || sign_in.load(Ordering::Acquire)) {
                        account.close_login(&app);
                        restore(&app);
                        emit(&app, MAIN, "youtube:accountConnected", json!([]));
                        break;
                    }
                }
            }
        });
        Ok(())
    }
}

struct PrivateStore(WebviewWindow);
impl Drop for PrivateStore {
    fn drop(&mut self) {
        let _ = self.0.destroy();
    }
}

fn track_sign_in(url: &Url, signed_in: &AtomicBool) -> bool {
    static ACCOUNTS: LazyLock<HashSet<String>> = LazyLock::new(|| {
        let domains: Vec<String> = serde_json::from_str(include_str!(
            "../../../src/desktop/main/services/googleAccountDomains.json"
        ))
        .expect("Invalid Google sign-in domain list");
        domains
            .into_iter()
            .map(|domain| format!("accounts.{domain}"))
            .chain(std::iter::once("accounts.youtube.com".to_owned()))
            .collect()
    });
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if ACCOUNTS.contains(host) {
        signed_in.store(true, Ordering::Release);
        return true;
    }
    matches!(
        host,
        "www.youtube.com"
            | "music.youtube.com"
            | "consent.youtube.com"
            | "consent.google.com"
            | "myaccount.google.com"
    )
}

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[test]
    fn login_navigation_only_marks_exact_https_account_hosts() {
        for url in [
            "https://accounts.google.ro/",
            "https://accounts.google.de/",
            "https://accounts.google.co.uk/",
            "https://accounts.google.com.br/",
            "https://accounts.youtube.com/accounts/SetSID",
        ] {
            let signed_in = AtomicBool::new(false);
            assert!(track_sign_in(&Url::parse(url).unwrap(), &signed_in));
            assert!(signed_in.load(Ordering::Acquire));
        }
        for url in [
            "http://accounts.google.ro/",
            "https://user:secret@accounts.google.ro/",
            "https://accounts.google.ro:444/",
            "https://accounts.google.ro.evil.test/",
            "https://evil.google.ro/",
            "https://accounts.evilgoogle.ro/",
        ] {
            let signed_in = AtomicBool::new(false);
            assert!(!track_sign_in(&Url::parse(url).unwrap(), &signed_in));
            assert!(!signed_in.load(Ordering::Acquire));
        }
    }
}
