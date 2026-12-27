use crate::{
    auth::{Cipher, YouTubeAccount},
    controls::Controls,
    discord::Presence,
    lan::Lan,
    library::LibraryHost,
    listen::Listen,
    media::{Destination, Downloads, Media, WALLPAPER_EXTENSIONS},
    offline::{self, OfflineCache},
    playlist::{self, VkImport},
    privacy::Privacy,
    profile,
    rooms::Rooms,
    runtime::{emit, resource_directory, Runtime},
    updates::Updates,
};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

pub const MAIN: &str = "main";
const WIDGET: &str = "widget";
pub const OVERLAY: &str = "overlay";

#[derive(Default)]
struct Desktop {
    playback: Mutex<Value>,
    russian: AtomicBool,
    exiting: AtomicBool,
    saved: AtomicBool,
}

struct Profile {
    directory: PathBuf,
    legacy: Option<PathBuf>,
}

fn fail(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub fn restore(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        publish_visibility(&window);
    }
}

fn is_visible(window: &WebviewWindow) -> bool {
    window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
}

fn publish_visibility(window: &WebviewWindow) {
    let visible = is_visible(window);
    emit(
        window.app_handle(),
        MAIN,
        "ui:windowVisible",
        json!([visible]),
    );
    emit(
        window.app_handle(),
        MAIN,
        "ui:animationsPaused",
        json!([!visible || !window.is_focused().unwrap_or(false)]),
    );
}

pub fn make_window(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    let document = match label {
        WIDGET => "index.html#/widget",
        OVERLAY => "index.html#/overlay",
        _ => "index.html",
    };
    let origin = app
        .config()
        .build
        .dev_url
        .as_ref()
        .filter(|_| cfg!(dev))
        .map(|url| {
            (
                url.scheme().to_owned(),
                url.host_str().unwrap_or("").to_owned(),
                url.port_or_known_default(),
            )
        });
    let media_port = app.state::<Media>().port();
    let private = app.state::<Privacy>().active;
    let handle = app.clone();
    let open_links = label == MAIN;
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(document.into()))
        .decorations(false)
        .on_navigation(move |url| {
            let coordinates = (url.scheme(), url.host_str(), url.port_or_known_default());
            if let Some((scheme, host, port)) = &origin {
                coordinates == (scheme.as_str(), Some(host.as_str()), *port)
            } else {
                matches!(coordinates, ("tauri", Some("localhost"), None) |
                    ("http", Some("tauri.localhost"), Some(80)))
            }
        })
        .on_new_window(move |url, _| {
            if open_links && matches!(url.scheme(), "http" | "https")
                && url.username().is_empty() && url.password().is_none()
            {
                let _ = handle.opener().open_url(url.to_string(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
        .initialization_script(format!(
            "Object.defineProperty(window, '__SOSO_MEDIA_ORIGIN__', {{ value: 'http://127.0.0.1:{media_port}' }});"
        ));
    let builder = if private {
        let policy = format!(
            "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' ipc: http://ipc.localhost http://127.0.0.1:{media_port} blob: data:; media-src 'self' http://127.0.0.1:{media_port} blob: data:; img-src 'self' http://127.0.0.1:{media_port} blob: data:; object-src 'none'; form-action 'none'"
        ).parse::<tauri::http::HeaderValue>().expect("valid local media port");
        builder
            .initialization_script(
                "Object.defineProperty(window, '__SOSO_PRIVATE_MODE__', {value:true});",
            )
            .on_web_resource_request(move |_, response| {
                response
                    .headers_mut()
                    .append("Content-Security-Policy", policy.clone());
            })
    } else {
        builder
    };
    let builder = if let Some(profile) = std::env::var_os("SOSO_TAURI_PROFILE") {
        builder.data_directory(PathBuf::from(profile).join("webview"))
    } else {
        builder
    };
    #[cfg(windows)]
    let builder = builder.additional_browser_args(if private {
        "--autoplay-policy=no-user-gesture-required --disable-background-timer-throttling --disable-background-networking --dns-prefetch-disable"
    } else {
        "--autoplay-policy=no-user-gesture-required --disable-background-timer-throttling"
    });
    let profile = app.state::<Profile>();
    let builder = match (label, profile.legacy.as_deref()) {
        (MAIN, Some(legacy)) => profile::restore_preferences(builder, &profile.directory, legacy),
        _ => builder,
    };
    match label {
        WIDGET => builder
            .title("SoSo Music Widget")
            .inner_size(270.0, 105.0)
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .minimizable(false)
            .skip_taskbar(true)
            .build(),
        OVERLAY => builder
            .title("SoSo Music Overlay")
            .inner_size(340.0, 80.0)
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .focused(false)
            .focusable(false)
            .visible(false)
            .build(),
        _ => builder
            .title("SoSo Music")
            .inner_size(1200.0, 800.0)
            .min_inner_size(920.0, 620.0)
            .background_color(tauri::window::Color(18, 18, 18, 255))
            .center()
            .build(),
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "SoSo Music", true, None::<&str>)?;
    let play = MenuItem::with_id(app, "play", "Play / Pause", true, None::<&str>)?;
    let previous = MenuItem::with_id(app, "prev", "Previous", true, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", "Next", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Exit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &play, &previous, &next, &quit])?;
    let mut tray = TrayIconBuilder::new()
        .tooltip("SoSo Music")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => restore(app),
            "quit" => app.exit(0),
            "play" => emit(app, MAIN, "widget:command", json!(["togglePlay"])),
            "prev" => emit(app, MAIN, "widget:command", json!(["prev"])),
            "next" => emit(app, MAIN, "widget:command", json!(["next"])),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                restore(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn profile_directory(app: &AppHandle) -> Result<Profile, Box<dyn std::error::Error>> {
    let custom = std::env::var_os("SOSO_TAURI_PROFILE").map(PathBuf::from);
    let profile = custom.clone().unwrap_or(app.path().app_data_dir()?);
    fs::create_dir_all(&profile)?;
    let legacy = if custom.is_some() {
        #[cfg(debug_assertions)]
        let legacy = std::env::var_os("SOSO_TAURI_LEGACY_PROFILE").map(PathBuf::from);
        #[cfg(not(debug_assertions))]
        let legacy = None;
        legacy
    } else {
        profile.parent().and_then(|parent| {
            ["SoSo Music", "soso-music"]
                .iter()
                .map(|name| parent.join(name))
                .find(|old| {
                    old.join("soso_music.sqlite").is_file()
                        || old.join("soso_music.sqlite.bak").is_file()
                })
        })
    };
    if let Some(old) = &legacy {
        migrate_library(&profile, old)?;
    }
    Ok(Profile {
        directory: profile,
        legacy,
    })
}

fn migrate_library(profile: &Path, old: &Path) -> std::io::Result<()> {
    // A missing primary with a local backup belongs to SQLite recovery.
    let primary = profile.join("soso_music.sqlite");
    if primary.try_exists()? || soso_library_db::Library::has_backup(&primary)? {
        return Ok(());
    }
    for file in [
        "desktop-controls.json",
        "wallpaper-access.json",
        "lastfm-api-key.json",
    ] {
        copy_new(&old.join(file), &profile.join(file))?;
    }
    let offline = old.join("offline-audio");
    if offline.is_dir() {
        let destination = profile.join("offline-audio");
        fs::create_dir_all(&destination)?;
        for entry in fs::read_dir(offline)? {
            let entry = entry?;
            if entry.file_type()?.is_file()
                && matches!(
                    entry.path().extension().and_then(|ext| ext.to_str()),
                    Some("mp3" | "mp4" | "webm" | "ogg" | "aac")
                )
            {
                copy_new(&entry.path(), &destination.join(entry.file_name()))?;
            }
        }
    }
    copy_new(&old.join("soso_music.sqlite"), &primary)?;
    copy_new(
        &old.join("soso_music.sqlite.bak"),
        &profile.join("soso_music.sqlite.bak"),
    )
}

fn copy_new(from: &Path, to: &Path) -> std::io::Result<()> {
    if to.try_exists()? {
        return Ok(());
    }
    let mut source = match fs::File::open(from) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let parent = to
        .parent()
        .ok_or_else(|| std::io::Error::other("Missing profile path"))?;
    let mut target = tempfile::NamedTempFile::new_in(parent)?;
    std::io::copy(&mut source, &mut target)?;
    target.as_file().sync_all()?;
    match target.persist_noclobber(to) {
        Ok(_) => Ok(()),
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error.error),
    }
}

#[test]
fn migration_prefers_the_current_profiles_backup_to_a_stale_legacy_primary() {
    let old = tempfile::tempdir().unwrap();
    let current = tempfile::tempdir().unwrap();
    let name = "soso_music.sqlite";
    let primary = current.path().join(name);
    fs::write(old.path().join(name), b"legacy").unwrap();
    migrate_library(current.path(), old.path()).unwrap();
    assert_eq!(fs::read(&primary).unwrap(), b"legacy");
    fs::write(&primary, b"current").unwrap();
    migrate_library(current.path(), old.path()).unwrap();
    assert_eq!(fs::read(&primary).unwrap(), b"current");
    let backup = current.path().join("soso_music.sqlite.bak");
    fs::rename(&primary, &backup).unwrap();
    migrate_library(current.path(), old.path()).unwrap();
    assert!(!primary.exists());
    assert_eq!(fs::read(backup).unwrap(), b"current");
}

fn main_request_allowed(label: &str, channel: &str, arguments: usize) -> bool {
    label == MAIN && !channel.starts_with("internal:") && channel.len() <= 80 && arguments <= 8
}

#[test]
fn only_main_can_dispatch_privileged_actions() {
    for channel in [
        "youtube:connectAccount",
        "youtube:disconnectAccount",
        "youtube:importSession",
        "youtube:refreshSession",
        "youtube:accountStatus",
        "lastfm:saveKey",
        "rooms:request",
        "sync:start",
        "db:importDatabase",
    ] {
        assert!(main_request_allowed(MAIN, channel, 1));
        for label in [WIDGET, OVERLAY, "youtube-login", "unknown"] {
            assert!(!main_request_allowed(label, channel, 1));
        }
    }
    assert!(!main_request_allowed(MAIN, "internal:youtubeCookies", 1));
    assert!(!main_request_allowed(MAIN, "music:search", 9));
}

#[tauri::command]
async fn desktop_request(
    window: WebviewWindow,
    channel: String,
    args: Vec<Value>,
    missing: Vec<usize>,
) -> Result<Value, String> {
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    let label = window.label();
    let first = args.first().unwrap_or(&Value::Null);

    if channel == "widget:close" && label == WIDGET {
        window.close().map_err(fail)?;
        return Ok(Value::Null);
    }
    if label == OVERLAY {
        if channel == "overlay:getState" {
            emit(app, MAIN, "widget:command", json!(["requestState"]));
            return Ok(desktop.playback.lock().map_err(fail)?.clone());
        }
        if channel == "overlay:getLanguage" {
            return Ok(json!(if desktop.russian.load(Ordering::Relaxed) {
                "ru"
            } else {
                "en"
            }));
        }
        return app
            .state::<Controls>()
            .command(&window, &channel, &args)
            .await;
    }
    if !main_request_allowed(label, &channel, args.len()) {
        return Err("Desktop action is unavailable in this window".into());
    }

    let privacy = app.state::<Privacy>();
    match channel.as_str() {
        "privacy:status" if cfg!(windows) => return privacy.status().map_err(fail),
        "privacy:set" if cfg!(windows) => {
            return privacy
                .set(first.as_bool().ok_or("Expected a boolean")?)
                .map_err(fail);
        }
        _ => {}
    }
    if let Some(result) = privacy.restrict(&channel) {
        return result;
    }
    if matches!(channel.as_str(), "music:getLyrics" | "music:hasLyrics") {
        let lines = crate::lyrics::request(app, app.state::<Media>().client(), first, privacy.active).await;
        return Ok(if channel == "music:hasLyrics" {
            Value::Bool(lines.is_array())
        } else {
            lines
        });
    }

    if channel.starts_with("db:")
        || channel.starts_with("tastePolicy:")
        || channel == "library:persistenceStatus"
    {
        let (command, args, missing) = (channel.clone(), args.clone(), missing.clone());
        if let Some(reply) = app
            .state::<LibraryHost>()
            .dispatch(app, command, args, missing)
            .await?
        {
            return Ok(reply);
        }
    }

    match channel.as_str() {
        "offline:download" => {
            let cache = app.state::<OfflineCache>();
            let media = app.state::<Media>();
            return app
                .state::<Downloads>()
                .request(
                    app,
                    &media,
                    first,
                    args.get(1),
                    Destination::Offline(cache.staging()?),
                )
                .await;
        }
        "temporaryAudio:download" => {
            let media = app.state::<Media>();
            let id = args.get(1).ok_or("Missing temporary audio request ID")?;
            let budget = args
                .get(2)
                .and_then(Value::as_u64)
                .and_then(|bytes| usize::try_from(bytes).ok())
                .ok_or("Invalid temporary audio size limit")?;
            return media
                .temporary_downloads()
                .request(app, &media, first, Some(id), Destination::Temporary(budget))
                .await;
        }
        "temporaryAudio:cancel" => {
            app.state::<Media>().temporary_downloads().cancel(first);
            return Ok(Value::Null);
        }
        "temporaryAudio:remove" => {
            let media = app.state::<Media>();
            if let Some(path) = first
                .as_str()
                .and_then(|id| media.files().existing_temporary(id))
            {
                match tokio::fs::remove_file(path).await {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.to_string()),
                }
            }
            return Ok(Value::Null);
        }
        action if action.starts_with("offline:") => {
            return app.state::<OfflineCache>().dispatch(channel, args).await;
        }
        "youtube:accountStatus"
        | "youtube:connectAccount"
        | "youtube:refreshSession"
        | "youtube:importSession"
        | "youtube:disconnectAccount" => {
            return app
                .state::<YouTubeAccount>()
                .command(&window, &channel)
                .await;
        }
        "playlist:readExternal" | "playlist:readVkInWindow" => {
            let input = first.as_str().unwrap_or_default();
            let media = app.state::<Media>();
            return Ok(if channel == "playlist:readVkInWindow" {
                app.state::<VkImport>()
                    .read(&window, &media.client(), input)
                    .await
            } else {
                playlist::read(input, &media.client()).await
            });
        }
        "playlist:cancelVkRead" => app.state::<VkImport>().cancel(),
        "rooms:request" => return app.state::<Rooms>().request(app, first.clone()).await,
        "music:offlineAudioUrl" => {
            let found = first
                .as_str()
                .filter(|id| app.state::<Media>().files().existing_audio(id).is_some());
            return Ok(json!(found.map(|id| format!("media://offline/{id}"))));
        }
        "music:getFullStreamUrl" | "music:getVideoStream" => {
            let result = app
                .state::<Runtime>()
                .request(MAIN, &channel, args, missing)
                .await?;
            return Ok(match result.as_str() {
                Some(url) if !url.is_empty() => json!(app.state::<Media>().wrap(url)),
                _ => result,
            });
        }
        "music:cancelAudioDownload" => {
            app.state::<Downloads>().cancel(first);
        }
        name if name.starts_with("desktopControls:") || name.starts_with("overlay:") => {
            return app
                .state::<Controls>()
                .command(&window, &channel, &args)
                .await;
        }
        "window:minimize" => {
            window.minimize().map_err(fail)?;
            publish_visibility(&window);
        }
        "window:maximize" => {
            let maximized = !window.is_maximized().map_err(fail)?;
            if maximized {
                window.maximize()
            } else {
                window.unmaximize()
            }
            .map_err(fail)?;
            return Ok(json!(maximized));
        }
        "window:isMaximized" => {
            return window
                .is_maximized()
                .map(|value| json!(value))
                .map_err(fail)
        }
        "window:close" => {
            if cfg!(target_os = "linux") {
                app.exit(0);
            } else {
                window.hide().map_err(fail)?;
            }
            publish_visibility(&window);
        }
        "ui:getWindowVisible" => return Ok(json!(is_visible(&window))),
        "ui:getAnimationsPaused" => {
            return Ok(json!(
                !is_visible(&window) || !window.is_focused().map_err(fail)?
            ))
        }
        "widget:isOpen" => {
            return Ok(json!(app
                .get_webview_window(WIDGET)
                .is_some_and(|widget| is_visible(&widget))))
        }
        "widget:toggle" => {
            if let Some(widget) = app.get_webview_window(WIDGET) {
                widget.close().map_err(fail)?;
                return Ok(json!(false));
            }
            make_window(app, WIDGET).map_err(fail)?;
            emit(app, MAIN, "widget:visibilityChanged", json!([true]));
            return Ok(json!(true));
        }
        "app:checkUpdates" => return Ok(app.state::<Updates>().check(app).await),
        "app:getAvailableUpdate" => return Ok(app.state::<Updates>().available()),
        "listen:ready" => app.state::<Listen>().ready(),
        "discord:updateActivity" => app
            .state::<Presence>()
            .update(args.first().unwrap_or(&Value::Null)),
        "discord:clearActivity" => app.state::<Presence>().clear(),
        "discord:toggleRpc" => {
            let enabled = args
                .first()
                .and_then(Value::as_bool)
                .ok_or("Invalid Discord setting")?;
            app.state::<Presence>().toggle(enabled);
        }
        "sync:start" => return app.state::<Lan>().start(app.clone()).map_err(fail),
        "sync:stop" => return Ok(app.state::<Lan>().stop()),
        "sync:status" => return Ok(app.state::<Lan>().status()),
        "sync:pendingImport" => return Ok(app.state::<Lan>().pending()),
        "sync:respondImport" => {
            let id = args.first().and_then(Value::as_str);
            let accepted = args.get(1).and_then(Value::as_bool);
            return Ok(json!(id.zip(accepted).is_some_and(|(id, accepted)| {
                app.state::<Lan>().respond(id, accepted)
            })));
        }
        "app:setInterfaceLanguage" => {
            let russian = match first.as_str() {
                Some("ru") => true,
                Some("en") => false,
                _ => return Err("Unsupported interface language".into()),
            };
            desktop.russian.store(russian, Ordering::Relaxed);
            emit(app, OVERLAY, "overlay:languageChanged", json!([first]));
            return app
                .state::<Runtime>()
                .request(MAIN, &channel, args, missing)
                .await;
        }
        "app:openLogFile" => {
            let file = app
                .state::<Runtime>()
                .request(MAIN, "internal:logPath", vec![], vec![])
                .await?;
            let file = file.as_str().ok_or("Log file unavailable")?;
            app.opener().open_path(file, None::<&str>).map_err(fail)?;
            return Ok(json!({"success": true, "filePath": file}));
        }
        "db:exportDatabase"
        | "db:importDatabase"
        | "wallpaper:selectVideo"
        | "app:selectZapretFile" => {
            let russian = desktop.russian.load(Ordering::Relaxed);
            let picker = app.dialog().file().set_parent(&window);
            let (path, command) = match channel.as_str() {
                "db:exportDatabase" => (
                    picker
                        .set_title(if russian {
                            "Экспорт резервной копии SoSo Music"
                        } else {
                            "Export SoSo Music backup"
                        })
                        .set_file_name("soso_music_backup.json")
                        .add_filter("JSON", &["json"])
                        .blocking_save_file(),
                    "internal:export",
                ),
                "db:importDatabase" => (
                    picker
                        .set_title(if russian {
                            "Импорт резервной копии SoSo Music"
                        } else {
                            "Import SoSo Music backup"
                        })
                        .add_filter("JSON", &["json"])
                        .blocking_pick_file(),
                    "internal:import",
                ),
                "app:selectZapretFile" => (
                    picker
                        .set_title(if russian {
                            "Выберите список Zapret"
                        } else {
                            "Select a Zapret list"
                        })
                        .add_filter("Zapret", &["txt"])
                        .blocking_pick_file(),
                    "internal:zapretList",
                ),
                _ => (
                    picker
                        .set_title(if russian {
                            "Выберите фон приложения"
                        } else {
                            "Select a wallpaper"
                        })
                        .add_filter("Media", WALLPAPER_EXTENSIONS)
                        .blocking_pick_file(),
                    "wallpaper",
                ),
            };
            let Some(path) = path else {
                if channel == "app:selectZapretFile" {
                    return Ok(json!({"canceled": true}));
                }
                return Ok(json!({"success": false, "canceled": true}));
            };
            let path = path.into_path().map_err(fail)?;
            if command == "internal:export" {
                return app.state::<LibraryHost>().export_file(path).await;
            }
            if command == "internal:import" {
                return app.state::<LibraryHost>().import_file(app, path).await;
            }
            if command == "wallpaper" {
                return app
                    .state::<Media>()
                    .files()
                    .select_wallpaper(&path)
                    .map_err(fail);
            }
            return app
                .state::<Runtime>()
                .request(MAIN, command, vec![json!(path)], vec![])
                .await;
        }
        _ => {
            return app
                .state::<Runtime>()
                .request(MAIN, &channel, args, missing)
                .await
        }
    }
    Ok(Value::Null)
}

#[tauri::command]
async fn desktop_message(
    window: WebviewWindow,
    channel: String,
    args: Vec<Value>,
    missing: Vec<usize>,
) -> Result<(), String> {
    let app = window.app_handle();
    let first = args.first().unwrap_or(&Value::Null);
    match (window.label(), channel.as_str()) {
        (MAIN, "logger:logPlaybackEvent") => {
            app.state::<Runtime>()
                .request(MAIN, &channel, args, missing)
                .await?;
        }
        (MAIN, "widget:sendState") => {
            *app.state::<Desktop>().playback.lock().map_err(fail)? = first.clone();
            emit(app, WIDGET, "widget:stateUpdate", json!([first]));
            emit(app, OVERLAY, "widget:stateUpdate", json!([first]));
        }
        (MAIN, "widget:sendProgress") => {
            if first
                .as_f64()
                .is_some_and(|value| value.is_finite() && value >= 0.0)
            {
                emit(app, WIDGET, "widget:progress", json!([first]));
            }
        }
        (WIDGET | OVERLAY, "widget:command") => {
            let command = first["command"].as_str().ok_or("Invalid widget command")?;
            let data = first.get("data");
            let valid = match command {
                "seek" | "setVolume" => data.and_then(Value::as_f64).is_some_and(|value| {
                    (0.0..=if command == "seek" { 86400.0 } else { 1.0 }).contains(&value)
                }),
                "requestState" | "togglePlay" | "next" | "prev" | "toggleLike" => data.is_none(),
                _ => false,
            };
            if valid {
                emit(app, MAIN, "widget:command", json!([command, data]));
            }
        }
        _ => return Err("Desktop message is unavailable in this window".into()),
    }
    Ok(())
}

fn configure_listen_links(app: &AppHandle) {
    let handle = app.clone();
    let deliver = move |urls: Vec<tauri::Url>| {
        handle.state::<Listen>().open(&urls);
    };
    if let Ok(Some(initial)) = app.deep_link().get_current() {
        deliver(initial);
    }
    app.deep_link()
        .on_open_url(move |event| deliver(event.urls()));

    // Let the packaged application own the protocol association at installation time.
    let registered = app.deep_link().is_registered("sosomusic").unwrap_or(false);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let origin = app.state::<Listen>().serve().await;
        app.state::<Presence>().configure(origin, registered);
    });
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| restore(app)))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            desktop_request,
            desktop_message,
            offline::offline_cache_chunk
        ])
        .on_page_load(|webview, event| {
            if webview.label() == MAIN && event.event() == PageLoadEvent::Started {
                webview.state::<Lan>().cancel_approval();
                if let Some(media) = webview.try_state::<Media>() {
                    media.temporary_downloads().cancel_all();
                    let media = media.inner().clone();
                    tauri::async_runtime::spawn(async move { media.clear_temporary().await });
                }
            }
        })
        .setup(|app| {
            let profile_state = profile_directory(app.handle())?;
            let profile = profile_state.directory.clone();
            let privacy = Privacy::load(&profile)?;
            let private = privacy.active;
            app.manage(privacy);
            app.manage(profile_state);
            let resources = resource_directory(app.handle()).map_err(std::io::Error::other)?;
            let media = tauri::async_runtime::block_on(Media::start(
                &profile,
                app.config().build.dev_url.as_ref().filter(|_| cfg!(dev)),
            ))?;
            app.manage(OfflineCache::new(&profile, media.clone()));
            app.manage(media);
            let library = match LibraryHost::open(&profile) {
                Ok(library) => library,
                Err(error) => {
                    let handle = app.handle().clone();
                    app.dialog()
                        .message(format!("Не удалось открыть медиатеку.\n\n{error}"))
                        .title("SoSo Music")
                        .kind(MessageDialogKind::Error)
                        .show(move |_| handle.exit(1));
                    return Ok(());
                }
            };
            app.manage(library);
            app.manage(Lan::default());
            app.manage(Listen::new(app.handle().clone()));
            app.manage(Presence::start());
            app.manage(Updates::new()?);
            if !private {
                Updates::monitor(app.handle().clone());
            }
            app.manage(Downloads::default());
            app.manage(Cipher::new(&profile));
            app.manage(YouTubeAccount::new(&profile));
            app.manage(VkImport::new(&profile));
            app.manage(Rooms::new(&resources));
            app.manage(Desktop {
                russian: AtomicBool::new(true),
                ..Desktop::default()
            });
            app.manage(Controls::load(&profile));
            app.state::<Controls>().register(app.handle());
            app.manage(Runtime::launch(app.handle().clone(), resources, profile));
            let main = make_window(app.handle(), MAIN)?;
            if !private {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let _ = handle
                        .state::<YouTubeAccount>()
                        .command(&main, "youtube:accountStatus")
                        .await;
                });
            }
            configure_listen_links(app.handle());
            setup_tray(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match (window.label(), event) {
                (MAIN, WindowEvent::CloseRequested { api, .. }) => {
                    api.prevent_close();
                    if cfg!(target_os = "linux") {
                        app.exit(0);
                    } else {
                        let _ = window.hide();
                    }
                    if let Some(window) = app.get_webview_window(MAIN) {
                        publish_visibility(&window);
                    }
                }
                (MAIN, WindowEvent::Focused(focused)) => {
                    if let Some(window) = app.get_webview_window(MAIN) {
                        publish_visibility(&window);
                    }
                    app.state::<Controls>().on_player_focus(app, *focused);
                }
                (MAIN, WindowEvent::Resized(_)) => {
                    if let Some(window) = app.get_webview_window(MAIN) {
                        publish_visibility(&window);
                    }
                }
                (WIDGET, WindowEvent::Destroyed) => {
                    emit(app, MAIN, "widget:visibilityChanged", json!([false]))
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("Unable to start SoSo Music");
    app.run(|app, event| {
        if let RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } = &event
        {
            if label == OVERLAY {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    app.state::<Controls>().on_overlay_destroyed(&app).await;
                });
            }
        }
        if let RunEvent::Exit = event {
            if let Some(rooms) = app.try_state::<Rooms>() {
                rooms.stop();
            }
            if let Some(lan) = app.try_state::<Lan>() {
                lan.stop();
            }
            return;
        }
        if let RunEvent::ExitRequested { api, .. } = event {
            let Some(desktop) = app.try_state::<Desktop>() else {
                return;
            };
            if desktop.saved.load(Ordering::Acquire) {
                return;
            }
            api.prevent_exit();
            if desktop.exiting.swap(true, Ordering::AcqRel) {
                return;
            }
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let library = app.state::<LibraryHost>();
                let save = tokio::time::timeout(Duration::from_secs(8), library.flush()).await;
                let desktop = app.state::<Desktop>();
                if !matches!(save, Ok(Ok(_))) {
                    let russian = desktop.russian.load(Ordering::Relaxed);
                    let close = app
                        .dialog()
                        .message(if russian {
                            "Не удалось сохранить медиатеку. Закрыть приложение?"
                        } else {
                            "Unable to save the library. Close the player?"
                        })
                        .title("SoSo Music")
                        .kind(MessageDialogKind::Error)
                        .buttons(MessageDialogButtons::YesNo)
                        .blocking_show();
                    if !close {
                        desktop.exiting.store(false, Ordering::Release);
                        restore(&app);
                        return;
                    }
                }
                desktop.saved.store(true, Ordering::Release);
                app.exit(0);
            });
        }
    });
}
