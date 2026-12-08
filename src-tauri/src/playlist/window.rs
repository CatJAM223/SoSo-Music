use super::{parse, vk, Http, ImportError, ImportResult, Link, Playlist};
use reqwest::{Client, Url};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const LABEL: &str = "vk-import";
const TITLE: &str = "VK — загрузка плейлиста";

pub struct VkImport {
    profile: PathBuf,
    active: Mutex<Option<CancellationToken>>,
}

impl VkImport {
    pub fn new(profile: &Path) -> Self {
        Self {
            profile: profile.join("vk-import-webview"),
            active: Mutex::default(),
        }
    }

    pub fn cancel(&self) {
        if let Ok(active) = self.active.lock() {
            if let Some(active) = active.as_ref() {
                active.cancel();
            }
        }
    }

    fn begin(&self) -> ImportResult<Attempt<'_>> {
        let mut active = self.active.lock().map_err(|_| ImportError::network())?;
        if active.is_some() {
            return Err(ImportError::new(
                "access",
                "Окно VK уже открыто. Завершите загрузку или закройте его.",
            ));
        }
        let cancel = CancellationToken::new();
        *active = Some(cancel.clone());
        Ok(Attempt {
            service: self,
            cancel,
        })
    }

    pub async fn read(&self, parent: &WebviewWindow, client: &Client, input: &str) -> Value {
        let result = async {
            let Link::Vk(link) = parse(input)? else {
                return Err(ImportError::new("invalid_url", "Окно входа поддерживается только для VK."));
            };
            let attempt = self.begin()?;
            let browser = Browser::open(parent, &link, &self.profile, attempt.cancel.clone())
                .map_err(|_| ImportError::new("network", "Не удалось открыть VK. Проверьте подключение."))?;
            let http = Http { client, webview: Some(&browser.window) };
            tokio::select! {
                _ = attempt.cancel.cancelled() => Err(ImportError::new("access", "Загрузка VK отменена.")),
                result = tokio::time::timeout(Duration::from_secs(600), browser.read(&link, &http)) => {
                    result.unwrap_or_else(|_| Err(ImportError::new("access", "Время ожидания входа в VK истекло. Попробуйте ещё раз.")))
                }
            }
        }.await;
        match result {
            Ok(playlist) => json!({"success": true, "data": playlist}),
            Err(error) => error.result(),
        }
    }
}

struct Attempt<'a> {
    service: &'a VkImport,
    cancel: CancellationToken,
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        self.cancel.cancel();
        if let Ok(mut active) = self.service.active.lock() {
            *active = None;
        }
    }
}

struct Browser {
    window: WebviewWindow,
    children: Arc<Mutex<Vec<String>>>,
    loaded: Arc<Notify>,
    cancel: CancellationToken,
}

impl Browser {
    fn open(
        parent: &WebviewWindow,
        link: &vk::Link,
        profile: &Path,
        cancel: CancellationToken,
    ) -> tauri::Result<Self> {
        let app = parent.app_handle().clone();
        let children = Arc::new(Mutex::new(Vec::<String>::new()));
        let loaded = Arc::new(Notify::new());
        let child_list = children.clone();
        let load = loaded.clone();
        let playlist = link.url.clone();
        let popup_cancel = cancel.clone();
        let window = WebviewWindowBuilder::new(
            parent.app_handle(),
            LABEL,
            WebviewUrl::External(link.url.clone()),
        )
        .parent(parent)?
        .title(TITLE)
        .inner_size(900.0, 760.0)
        .center()
        .incognito(true)
        .data_directory(profile.into())
        .on_navigation(vk::navigation)
        .on_page_load(move |_, page| {
            if page.event() == PageLoadEvent::Finished {
                load.notify_one();
            }
        })
        .on_new_window(move |url, features| {
            if popup_cancel.is_cancelled()
                || (url.as_str() != "about:blank" && !vk::navigation(&url))
            {
                return NewWindowResponse::Deny;
            }
            let Some(parent) = app.get_webview_window(LABEL) else {
                return NewWindowResponse::Deny;
            };
            let label = format!("vk-import-{}", Uuid::new_v4());
            {
                let Ok(mut children) = child_list.lock() else {
                    return NewWindowResponse::Deny;
                };
                if children.len() >= 3 {
                    return NewWindowResponse::Deny;
                }
                children.push(label.clone());
            }
            let builder = WebviewWindowBuilder::new(
                &app,
                &label,
                WebviewUrl::External(Url::parse("about:blank").unwrap()),
            )
            .window_features(features)
            .parent(&parent);
            let child = builder.and_then(|builder| {
                builder
                    .title(TITLE)
                    .incognito(true)
                    .on_navigation(|url| url.as_str() == "about:blank" || vk::navigation(url))
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .build()
            });
            let Ok(child) = child else {
                if let Ok(mut children) = child_list.lock() {
                    children.retain(|name| name != &label);
                }
                return NewWindowResponse::Deny;
            };
            let children = child_list.clone();
            let playlist = playlist.clone();
            let cancel = popup_cancel.clone();
            child.on_window_event(move |event| {
                if matches!(event, WindowEvent::Destroyed) {
                    if let Ok(mut children) = children.lock() {
                        children.retain(|name| name != &label);
                    }
                    if !cancel.is_cancelled() {
                        let _ = parent.navigate(playlist.clone());
                    }
                }
            });
            NewWindowResponse::Create { window: child }
        })
        .build()?;
        let on_close = cancel.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                on_close.cancel();
            }
        });
        Ok(Self {
            window,
            children,
            loaded,
            cancel,
        })
    }

    async fn read(&self, link: &vk::Link, http: &Http<'_>) -> ImportResult<Playlist> {
        let mut failures = 0;
        loop {
            tokio::select! {
                _ = self.loaded.notified() => {}
                _ = tokio::time::sleep(Duration::from_secs(4)) => {}
            }
            let result = match vk::read(link, http, true).await {
                Err(error) if error.code != "incomplete" => vk::read(link, http, false).await,
                result => result,
            };
            match result {
                Ok(mut playlist) => {
                    if let Some(cover) = playlist.cover.take() {
                        playlist.cover = vk::cover(&cover, http).await;
                    }
                    return Ok(playlist);
                }
                Err(error) if error.code == "incomplete" => return Err(error),
                Err(mut error) => {
                    if self.window.url().is_ok_and(|url| vk::playlist_page(&url)) {
                        failures += 1;
                    } else {
                        failures = 0;
                    }
                    if failures >= 3 {
                        if error.code == "access" {
                            error.message = "VK открыл плейлист, но не отдал список треков. Проверьте доступ к нему в своём аккаунте и повторите импорт.".into();
                        }
                        return Err(error);
                    }
                }
            }
        }
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        self.cancel.cancel();
        let children = self
            .children
            .lock()
            .map(|mut children| std::mem::take(&mut *children))
            .unwrap_or_default();
        for label in children {
            if let Some(window) = self.window.app_handle().get_webview_window(&label) {
                let _ = window.destroy();
            }
        }
        let _ = self.window.destroy();
    }
}
