use crate::{
    desktop::{make_window, MAIN, OVERLAY},
    runtime::emit,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

const ACTIONS: [&str; 4] = ["overlay", "next", "prev", "togglePlay"];

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Point {
    x: f64,
    y: f64,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Layout {
    track: Point,
    controls: Point,
}

impl Default for Layout {
    fn default() -> Self {
        Self {
            track: Point { x: 0.04, y: 0.75 },
            controls: Point { x: 0.04, y: 0.9 },
        }
    }
}

impl Layout {
    fn from_value(value: Value) -> Result<Self, String> {
        let mut layout: Self =
            serde_json::from_value(value).map_err(|_| "INVALID_OVERLAY_LAYOUT".to_owned())?;
        for point in [&mut layout.track, &mut layout.controls] {
            point.x = point.x.clamp(0.0, 1.0);
            point.y = point.y.clamp(0.0, 1.0);
        }
        Ok(layout)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    shortcuts: BTreeMap<String, String>,
    overlay_enabled: bool,
    overlay_opacity: u64,
    layout: Layout,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            shortcuts: [
                ("overlay", "Control+Shift+Space"),
                ("next", "Control+Alt+Right"),
                ("prev", "Control+Alt+Left"),
                ("togglePlay", "Control+Alt+Space"),
            ]
            .into_iter()
            .map(|(action, key)| (action.to_owned(), key.to_owned()))
            .collect(),
            overlay_enabled: true,
            overlay_opacity: 100,
            layout: Layout::default(),
        }
    }
}

struct State {
    preferences: Preferences,
    unavailable: Vec<&'static str>,
    capturing: bool,
    requested: bool,
    editing: bool,
}

pub struct Controls {
    file: PathBuf,
    state: Mutex<State>,
    overlay: tokio::sync::Mutex<OverlayWindow>,
}

#[derive(Default)]
struct OverlayWindow {
    closing: bool,
}

impl Controls {
    pub fn load(directory: &Path) -> Self {
        let file = directory.join("desktop-controls.json");
        let mut preferences = Preferences::default();
        if let Ok(contents) = fs::read(&file) {
            if let Ok(saved) = serde_json::from_slice::<Value>(&contents) {
                if let Some(enabled) = saved["overlayEnabled"].as_bool() {
                    preferences.overlay_enabled = enabled;
                }
                if let Ok(opacity) = opacity(&saved["overlayOpacity"]) {
                    preferences.overlay_opacity = opacity;
                }
                if let Ok(layout) = Layout::from_value(saved["layout"].clone()) {
                    preferences.layout = layout;
                }
                if let Ok(shortcuts) =
                    serde_json::from_value::<BTreeMap<String, String>>(saved["shortcuts"].clone())
                {
                    if valid_shortcuts(&shortcuts) {
                        preferences.shortcuts = shortcuts;
                    }
                }
            }
        }
        let requested = preferences.overlay_enabled;
        Self {
            file,
            state: Mutex::new(State {
                preferences,
                requested,
                unavailable: Vec::new(),
                capturing: false,
                editing: false,
            }),
            overlay: tokio::sync::Mutex::default(),
        }
    }

    fn persist(&self, preferences: &Preferences) -> Result<(), String> {
        let data = serde_json::to_vec(preferences).map_err(|error| error.to_string())?;
        let directory = self.file.parent().ok_or("Missing preferences directory")?;
        let mut temporary =
            tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
        temporary
            .write_all(&data)
            .map_err(|error| error.to_string())?;
        temporary
            .persist(&self.file)
            .map_err(|error| error.error.to_string())?;
        Ok(())
    }

    pub fn register(&self, app: &AppHandle) {
        let mut state = self.state.lock().unwrap();
        register_keys(app, &mut state);
    }

    pub async fn command(
        &self,
        window: &WebviewWindow,
        channel: &str,
        args: &[Value],
    ) -> Result<Value, String> {
        let (result, refresh) = self.apply_command(window, channel, args)?;
        if refresh {
            self.sync_view(window.app_handle()).await?;
        }
        Ok(result)
    }

    fn apply_command(
        &self,
        window: &WebviewWindow,
        channel: &str,
        args: &[Value],
    ) -> Result<(Value, bool), String> {
        let app = window.app_handle();
        let first = args.first().unwrap_or(&Value::Null);
        let mut state = self.state.lock().map_err(|error| error.to_string())?;
        let mut refresh = false;
        let result = match (window.label(), channel) {
            (MAIN, "desktopControls:get") => status(&state),
            (MAIN, "desktopControls:capture") => {
                state.capturing = first.as_bool().ok_or("Invalid capture mode")?;
                register_keys(app, &mut state);
                status(&state)
            }
            (MAIN, "desktopControls:setShortcut") => {
                let action = first
                    .as_str()
                    .filter(|action| ACTIONS.contains(action))
                    .ok_or("INVALID_SHORTCUT_ACTION")?;
                let key = args
                    .get(1)
                    .and_then(Value::as_str)
                    .ok_or("INVALID_SHORTCUT")?;
                if !key.is_empty() {
                    parse_shortcut(key)?;
                }
                let mut next = state.preferences.clone();
                next.shortcuts.insert(action.to_owned(), key.to_owned());
                if !valid_shortcuts(&next.shortcuts) {
                    return Err("DUPLICATE_SHORTCUT".into());
                }
                let previous = std::mem::replace(&mut state.preferences, next);
                let capturing = std::mem::replace(&mut state.capturing, false);
                register_keys(app, &mut state);
                let result = if state.unavailable.contains(&action) {
                    Err("SHORTCUT_IN_USE".into())
                } else {
                    self.persist(&state.preferences)
                };
                if let Err(error) = result {
                    state.preferences = previous;
                    state.capturing = capturing;
                    register_keys(app, &mut state);
                    return Err(error);
                }
                status(&state)
            }
            (MAIN, "overlay:setEnabled") => {
                let enabled = first.as_bool().ok_or("Invalid overlay setting")?;
                let mut next = state.preferences.clone();
                next.overlay_enabled = enabled;
                self.persist(&next)?;
                state.preferences = next;
                state.requested = enabled;
                state.editing = false;
                register_keys(app, &mut state);
                refresh = true;
                status(&state)
            }
            (MAIN, "overlay:setOpacity") => {
                let value = opacity(first)?;
                let mut next = state.preferences.clone();
                next.overlay_opacity = value;
                self.persist(&next)?;
                state.preferences = next;
                emit(app, OVERLAY, "overlay:opacityChanged", json!([value]));
                json!(value)
            }
            (MAIN | OVERLAY, "overlay:toggle") => {
                state.requested = state.preferences.overlay_enabled && !state.requested;
                state.editing = false;
                refresh = true;
                json!(state.requested)
            }
            (MAIN, "overlay:edit") => {
                if !state.preferences.overlay_enabled {
                    return Err("OVERLAY_DISABLED".into());
                }
                state.requested = true;
                state.editing = true;
                refresh = true;
                json!(true)
            }
            (OVERLAY, "overlay:finishEditing") => {
                state.editing = false;
                refresh = true;
                json!(false)
            }
            (OVERLAY, "overlay:getOpacity") => json!(state.preferences.overlay_opacity),
            (OVERLAY, "overlay:isEditing") => json!(state.editing),
            (OVERLAY, "overlay:getLayout") => json!(state.preferences.layout),
            (OVERLAY, "overlay:saveLayout") if state.editing => {
                let layout = Layout::from_value(first.clone())?;
                let mut next = state.preferences.clone();
                next.layout = layout;
                self.persist(&next)?;
                state.preferences = next;
                json!(layout)
            }
            _ => return Err("Desktop control is unavailable in this window".into()),
        };
        Ok((result, refresh))
    }

    pub fn on_player_focus(&self, app: &AppHandle, focused: bool) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let controls = app.state::<Controls>();
            if focused {
                controls.state.lock().unwrap().editing = false;
            }
            let _ = controls.sync_view(&app).await;
        });
    }

    pub async fn on_overlay_destroyed(&self, app: &AppHandle) {
        let was_closing = std::mem::take(&mut self.overlay.lock().await.closing);
        if was_closing {
            let _ = self.sync_view(app).await;
        }
    }

    async fn sync_view(&self, app: &AppHandle) -> Result<(), String> {
        // Tauri checks a window's label and registers it in separate steps.
        let mut lifecycle = self.overlay.lock().await;
        if lifecycle.closing {
            return Ok(());
        }
        let Some(main) = app.get_webview_window(MAIN) else {
            return Ok(());
        };
        let (editing, layout, enabled, requested) = {
            let state = self.state.lock().map_err(|error| error.to_string())?;
            (
                state.editing,
                state.preferences.layout,
                state.preferences.overlay_enabled,
                state.requested,
            )
        };
        let existing = app.get_webview_window(OVERLAY);
        if !enabled || !requested || (!editing && main.is_focused().unwrap_or(false)) {
            if let Some(overlay) = existing {
                overlay.hide().map_err(|error| error.to_string())?;
                if !enabled {
                    overlay.destroy().map_err(|error| error.to_string())?;
                    lifecycle.closing = true;
                }
            }
            return Ok(());
        }
        let overlay = existing
            .map(Ok)
            .unwrap_or_else(|| make_window(app, OVERLAY))
            .map_err(|error| error.to_string())?;
        if let Some(monitor) = main.current_monitor().map_err(|error| error.to_string())? {
            let bounds = monitor.work_area();
            let scale = monitor.scale_factor();
            let (width, height) = if editing {
                (bounds.size.width, bounds.size.height)
            } else {
                (
                    ((340.0 * scale).round() as u32).min(bounds.size.width),
                    ((80.0 * scale).round() as u32).min(bounds.size.height),
                )
            };
            let x = if editing {
                0
            } else {
                ((bounds.size.width - width) as f64 * layout.track.x).round() as i32
            };
            let y = if editing {
                0
            } else {
                ((bounds.size.height - height) as f64 * layout.track.y).round() as i32
            };
            overlay
                .set_position(PhysicalPosition::new(
                    bounds.position.x + x,
                    bounds.position.y + y,
                ))
                .and_then(|_| overlay.set_size(PhysicalSize::new(width, height)))
                .map_err(|error| error.to_string())?;
        }
        overlay
            .set_focusable(editing)
            .and_then(|_| overlay.set_ignore_cursor_events(!editing))
            .and_then(|_| overlay.show())
            .map_err(|error| error.to_string())?;
        if editing {
            overlay.set_focus().map_err(|error| error.to_string())?;
        }
        emit(app, OVERLAY, "overlay:editingChanged", json!([editing]));
        Ok(())
    }
}

fn status(state: &State) -> Value {
    json!({ "shortcuts": state.preferences.shortcuts, "unavailable": state.unavailable,
        "overlayEnabled": state.preferences.overlay_enabled, "overlayOpacity": state.preferences.overlay_opacity })
}

fn opacity(value: &Value) -> Result<u64, String> {
    value
        .as_u64()
        .filter(|value| (20..=100).contains(value))
        .ok_or("INVALID_OVERLAY_OPACITY".into())
}

fn parse_shortcut(value: &str) -> Result<Shortcut, String> {
    if value.len() > 100 {
        return Err("INVALID_SHORTCUT".into());
    }
    let (modifiers, key) = value.rsplit_once('+').unwrap_or(("", value));
    let key = match key {
        "Plus" => "Equal",
        "-" => "Minus",
        "=" => "Equal",
        ";" => "Semicolon",
        "," => "Comma",
        "." => "Period",
        "/" => "Slash",
        "\\" => "Backslash",
        "[" => "BracketLeft",
        "]" => "BracketRight",
        "`" => "Backquote",
        "numdec" => "NumpadDecimal",
        "numadd" => "NumpadAdd",
        "numsub" => "NumpadSubtract",
        "nummult" => "NumpadMultiply",
        "numdiv" => "NumpadDivide",
        _ => key,
    };
    let number = key
        .strip_prefix("num")
        .filter(|number| number.len() == 1 && number.as_bytes()[0].is_ascii_digit());
    let key = number
        .map(|number| format!("Numpad{number}"))
        .unwrap_or_else(|| key.to_owned());
    let shortcut = if modifiers.is_empty() {
        key
    } else {
        format!("{modifiers}+{key}")
    };
    shortcut.parse().map_err(|_| "INVALID_SHORTCUT".into())
}

fn valid_shortcuts(keys: &BTreeMap<String, String>) -> bool {
    let mut ids = HashSet::new();
    keys.len() == ACTIONS.len()
        && ACTIONS.iter().all(|action| {
            keys.get(*action).is_some_and(|key| {
                key.is_empty()
                    || parse_shortcut(key).is_ok_and(|shortcut| ids.insert(shortcut.id()))
            })
        })
}

fn register_keys(app: &AppHandle, state: &mut State) {
    let shortcuts = app.global_shortcut();
    let _ = shortcuts.unregister_all();
    state.unavailable.clear();
    if state.capturing {
        return;
    }
    for action in ACTIONS {
        let key = &state.preferences.shortcuts[action];
        if key.is_empty() || (action == "overlay" && !state.preferences.overlay_enabled) {
            continue;
        }
        let result = parse_shortcut(key).and_then(|shortcut| {
            shortcuts
                .on_shortcut(shortcut, move |app: &AppHandle, _, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    if action == "overlay" {
                        if let Some(window) = app.get_webview_window(MAIN) {
                            let app = app.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = app
                                    .state::<Controls>()
                                    .command(&window, "overlay:toggle", &[])
                                    .await;
                            });
                        }
                    } else {
                        emit(app, MAIN, "widget:command", json!([action]));
                    }
                })
                .map_err(|error| error.to_string())
        });
        if result.is_err() {
            state.unavailable.push(action);
        }
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[test]
    fn desktop_shortcuts_and_overlay_settings_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let controls = Controls::load(dir.path());
        let mut prefs = Preferences::default();
        assert!(valid_shortcuts(&prefs.shortcuts));
        for key in ["F8", "Control+num1", "Shift+numadd", ""] {
            prefs.shortcuts.insert("next".into(), key.into());
            assert!(valid_shortcuts(&prefs.shortcuts), "{key}");
        }
        prefs.overlay_enabled = false;
        prefs.overlay_opacity = 73;
        prefs.layout =
            Layout::from_value(json!({"track":{"x":-1,"y":0.5},"controls":{"x":2,"y":0}})).unwrap();
        controls.persist(&prefs).unwrap();
        let loaded = Controls::load(dir.path());
        let state = loaded.state.lock().unwrap();
        assert!(!state.requested);
        assert!(!state.preferences.overlay_enabled);
        assert_eq!(state.preferences.overlay_opacity, 73);
        assert_eq!(state.preferences.layout.track.x, 0.0);
        assert_eq!(state.preferences.layout.controls.x, 1.0);
        assert_eq!(state.preferences.shortcuts["next"], "");
    }
    #[test]
    fn invalid_preferences_do_not_discard_independent_fields() {
        let dir = tempfile::tempdir().unwrap();
        let ctrl = Controls::load(dir.path());
        let mut keys = Preferences::default().shortcuts;
        keys.insert("next".into(), keys["prev"].clone());
        assert!(!valid_shortcuts(&keys));
        assert!(parse_shortcut(&"x".repeat(101)).is_err());
        for value in [json!(101), json!(19), json!("40"), Value::Null] {
            assert!(opacity(&value).is_err());
        }
        fs::write(
            ctrl.file,
            json!({"shortcuts":keys,"overlayEnabled":false,"layout":false,"overlayOpacity":52})
                .to_string(),
        )
        .unwrap();
        let loaded = Controls::load(dir.path());
        let state = loaded.state.lock().unwrap();
        assert!(!state.preferences.overlay_enabled);
        assert_eq!(state.preferences.overlay_opacity, 52);
        assert_eq!(
            state.preferences.shortcuts,
            Preferences::default().shortcuts
        );
    }
    #[test]
    fn failed_save_does_not_leave_temporary_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let ctrl = Controls::load(dir.path());
        fs::create_dir(&ctrl.file).unwrap();
        assert!(ctrl.persist(&Preferences::default()).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
