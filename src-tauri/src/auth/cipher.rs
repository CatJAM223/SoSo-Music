use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tokio::sync::{oneshot, Mutex, Notify};

const LABEL: &str = "youtube-cipher";
const PAGE: &str = r#"<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-eval'; form-action 'none'; base-uri 'none'">"#;

pub struct Cipher {
    profile: PathBuf,
    running: Mutex<()>,
}

impl Cipher {
    pub fn new(profile: &Path) -> Self {
        Self {
            profile: profile.join("youtube-cipher-webview"),
            running: Mutex::new(()),
        }
    }

    pub async fn evaluate(&self, app: &AppHandle, code: &str) -> Result<Value, String> {
        if code.len() > 2 * 1024 * 1024 {
            return Err("YouTube player script too large".into());
        }
        let _slot = self.running.lock().await;
        let address = Url::parse(&format!("data:text/html;base64,{}", STANDARD.encode(PAGE)))
            .map_err(|_| "Could not initialize the signature window")?;
        let navigation = address.clone();
        let loaded = std::sync::Arc::new(Notify::new());
        let ready = loaded.clone();
        let doc = address.clone();
        let window = Ephemeral(
            WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(address))
                .visible(false)
                .skip_taskbar(true)
                .focusable(false)
                .incognito(true)
                .data_directory(self.profile.clone())
                .on_navigation(move |url| url == &navigation)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_page_load(move |_, page| {
                    if page.event() == PageLoadEvent::Finished && page.url() == &doc {
                        ready.notify_one();
                    }
                })
                .build()
                .map_err(|_| "Could not initialize the signature window")?,
        );
        tokio::time::timeout(Duration::from_secs(5), loaded.notified())
            .await
            .map_err(|_| "YouTube signature window timed out")?;
        let code = serde_json::to_string(code).map_err(|_| "Invalid YouTube player script")?;
        let script = format!("(() => {{ try {{ return JSON.stringify({{result: new Function({code})()}}); }} catch (_) {{ return JSON.stringify({{error: true}}); }} }})()");
        let (send, receive) = oneshot::channel();
        let send = std::sync::Mutex::new(Some(send));
        window
            .0
            .eval_with_callback(&script, move |message| {
                if let Some(send) = send.lock().ok().and_then(|mut slot| slot.take()) {
                    let _ = send.send(message);
                }
            })
            .map_err(|_| "Could not evaluate YouTube signature")?;
        let raw = tokio::time::timeout(Duration::from_secs(3), receive)
            .await
            .map_err(|_| "YouTube signature timed out")?
            .map_err(|_| "YouTube signature window closed")?;
        if raw.len() > 256 * 1024 {
            return Err("Invalid YouTube signature result".into());
        }
        let value: Value =
            serde_json::from_str(&raw).map_err(|_| "Invalid YouTube signature result")?;
        let value: Value = if let Some(text) = value.as_str() {
            serde_json::from_str(text).map_err(|_| "Invalid YouTube signature result")?
        } else {
            value
        };
        value
            .get("result")
            .filter(|result| result.is_object())
            .cloned()
            .ok_or_else(|| "Invalid YouTube signature result".into())
    }
}

struct Ephemeral(WebviewWindow);

impl Drop for Ephemeral {
    fn drop(&mut self) {
        let _ = self.0.destroy();
    }
}
