use crate::lines::Lines;
use js_sys::{Function, Promise, JSON};
use std::{cell::RefCell, rc::Rc};
use wasm_bindgen::{prelude::*, JsCast};
use wasm_bindgen_futures::{spawn_local, JsFuture};
use web_sys::{Event, EventTarget, HtmlElement as Html, KeyboardEvent, PointerEvent, Window};

fn window() -> Window {
    web_sys::window().unwrap()
}
fn now() -> f64 {
    window().performance().unwrap().now()
}
pub fn reduced_motion() -> bool {
    window()
        .match_media("(prefers-reduced-motion: reduce)")
        .ok()
        .flatten()
        .is_some_and(|m| m.matches())
}
pub fn child(parent: &Html, selector: &str) -> Html {
    parent
        .query_selector(selector)
        .unwrap()
        .expect("player template")
        .unchecked_into()
}
pub fn attr(node: &Html, name: &str, value: &str) {
    let _ = node.set_attribute(name, value);
}
pub fn remove(node: &Html, name: &str) {
    let _ = node.remove_attribute(name);
}
pub fn tr(callback: &Function, key: &str) -> String {
    callback
        .call1(&JsValue::NULL, &key.into())
        .ok()
        .and_then(|v| v.as_string())
        .unwrap_or_else(|| key.to_string())
}
fn stamp(value: f64) -> String {
    let seconds = value as u64;
    format!("{}:{:02}", seconds / 60, seconds % 60)
}

struct State {
    root: Html,
    header: Html,
    rail: Html,
    elapsed: Html,
    clock: Function,
    dispatch: Function,
    translate: Function,
    lines: Lines,
    generation: u32,
    duration: f64,
    playing: bool,
    visible: bool,
    guitar: bool,
    tab: String,
    preview: Option<f64>,
    last_time: Option<f64>,
    closing: Option<f64>,
    idle_at: f64,
    frame: Option<i32>,
    callback: Option<Closure<dyn FnMut()>>,
}
impl State {
    fn send(&self, action: &str, value: f64) {
        let _ = self
            .dispatch
            .call2(&JsValue::NULL, &action.into(), &value.into());
    }
    fn reveal(&mut self) {
        if self.idle_at.is_infinite() {
            remove(&self.header, "data-idle")
        }
        self.idle_at = now() + 4000.;
    }
    fn close(&mut self) {
        if self.closing.is_some() {
            return;
        }
        if reduced_motion() {
            self.send("close", 0.);
            return;
        }
        self.closing = Some(now() + 360.);
        attr(&self.root, "data-closing", "true");
        self.schedule();
    }
    fn schedule(&mut self) {
        let enabled = self.closing.is_some() || (self.playing && self.visible && !self.guitar);
        if enabled && self.frame.is_none() {
            self.frame = window()
                .request_animation_frame(self.callback.as_ref().unwrap().as_ref().unchecked_ref())
                .ok();
        } else if !enabled {
            if let Some(id) = self.frame.take() {
                let _ = window().cancel_animation_frame(id);
            }
        }
    }
    fn tick(&mut self) {
        if let Some(end) = self.closing {
            if now() >= end {
                self.send("close", 0.);
                return;
            }
        }
        self.schedule();
        if self.guitar || !self.visible {
            return;
        }
        if self.playing && now() >= self.idle_at {
            attr(&self.header, "data-idle", "");
            self.idle_at = f64::INFINITY;
        }
        let Some(time) = self
            .clock
            .call0(&JsValue::NULL)
            .ok()
            .and_then(|v| v.as_f64())
            .filter(|t| t.is_finite())
        else {
            return;
        };
        if self.last_time == Some(time) {
            return;
        }
        if self.preview.is_none() {
            self.progress(time)
        }
        self.lines.tick(time);
        self.last_time = Some(time);
    }
    fn progress(&self, time: f64) {
        let ratio = if self.duration > 0. {
            (time / self.duration).clamp(0., 1.)
        } else {
            0.
        };
        let _ = self
            .rail
            .style()
            .set_property("--playback-progress", &ratio.to_string());
        if self.preview.is_some() || self.last_time.is_none_or(|t| t as u64 != time as u64) {
            self.elapsed.set_text_content(Some(&stamp(time)));
            attr(&self.rail, "aria-valuenow", &(time as u64).to_string());
        }
    }
    fn seek(&mut self, time: f64) {
        self.preview = None;
        self.last_time = None;
        self.lines.follow(true);
        self.send("seek", time);
        self.tick();
    }
    fn pointer(&mut self, e: &PointerEvent) {
        match e.type_().as_str() {
            "pointerdown" => {
                let _ = self.rail.set_pointer_capture(e.pointer_id());
            }
            "pointercancel" => {
                self.preview = None;
                self.last_time = None;
                self.tick();
                return;
            }
            _ if self.preview.is_none() => return,
            _ => {}
        }
        let rect = self.rail.get_bounding_client_rect();
        if rect.width() <= 0. {
            return;
        }
        let time =
            ((e.client_x() as f64 - rect.left()) / rect.width()).clamp(0., 1.) * self.duration;
        if e.type_() == "pointerup" {
            self.seek(time)
        } else {
            self.preview = Some(time);
            self.progress(time)
        }
    }
    fn refresh_tab(&mut self) {
        let enabled = window()
            .local_storage()
            .ok()
            .flatten()
            .and_then(|store| store.get_item("soso_karaoke_chords").ok().flatten())
            .as_deref()
            == Some("true");
        self.lines.set_tab(if enabled {
            self.tab.clone()
        } else {
            String::new()
        });
        self.last_time = None;
    }
    fn handle(&mut self, event: Event) {
        match event.type_().as_str() {
            "storage" | "soso:settings-changed" => {
                self.refresh_tab();
                self.tick()
            }
            "error" => {
                if let Some(img) = event.target().and_then(|t| t.dyn_into::<Html>().ok()) {
                    img.set_hidden(true);
                    child(&self.root, ".cover-placeholder").set_hidden(false);
                }
            }
            "resize" => self.lines.layout(),
            "wheel" | "touchmove" => self.lines.follow(false),
            "pointermove" if event.current_target() == Some(self.root.clone().into()) => {
                self.reveal()
            }
            "keydown" => {
                let key: KeyboardEvent = event.unchecked_into();
                let target = key.target().and_then(|t| t.dyn_into::<Html>().ok());
                if target.as_ref().is_some_and(|t| {
                    t.is_content_editable()
                        || matches!(t.tag_name().as_str(), "INPUT" | "TEXTAREA" | "SELECT")
                }) {
                    return;
                }
                match key.key().as_str() {
                    "Escape" => self.close(),
                    " " if !key.repeat() => self.send("toggle", 0.),
                    "ArrowLeft" | "ArrowRight" if target.as_ref() == Some(&self.rail) => {
                        let delta = if key.key() == "ArrowLeft" { -5. } else { 5. };
                        self.seek((self.last_time.unwrap_or(0.) + delta).clamp(0., self.duration))
                    }
                    _ => return,
                }
                key.prevent_default();
            }
            "click" => {
                let Some(target) = event
                    .target()
                    .and_then(|t| t.dyn_into::<web_sys::Element>().ok())
                else {
                    return;
                };
                let Ok(Some(node)) = target.closest("[data-action],[data-karaoke-line]") else {
                    return;
                };
                if let Some(action) = node.get_attribute("data-action") {
                    match action.as_str() {
                        "close" => self.close(),
                        "follow" => self.lines.follow(true),
                        _ => self.send(&action, 0.),
                    }
                } else if let Some(time) = node
                    .get_attribute("data-karaoke-line")
                    .and_then(|s| s.parse().ok())
                    .and_then(|i| self.lines.seek_time(i))
                {
                    self.seek(time)
                }
            }
            _ => {
                if let Some(e) = event.dyn_ref::<PointerEvent>() {
                    self.pointer(e)
                }
            }
        }
    }
}

#[wasm_bindgen]
pub struct PlayerView {
    state: Rc<RefCell<State>>,
    listener: Closure<dyn FnMut(Event)>,
    targets: Vec<(EventTarget, &'static str)>,
}

#[wasm_bindgen]
impl PlayerView {
    #[wasm_bindgen(constructor)]
    pub fn new(host: Html, clock: Function, dispatch: Function, translate: Function) -> PlayerView {
        host.set_inner_html(include_str!("player.html"));
        let root = child(&host, ".karaoke-modal");
        attr(&root, "aria-label", &tr(&translate, "Караоке"));
        for (selector, key) in [
            ("[data-action=lyrics]", "Караоке"),
            ("[data-action=guitar]", "Гитара"),
            ("[data-action=follow]", "К текущей строке"),
        ] {
            child(&root, selector).set_text_content(Some(&tr(&translate, key)));
        }
        for (selector, key) in [
            ("[data-action=prev]", "Предыдущий трек"),
            ("[data-action=next]", "Следующий трек"),
            ("[data-action=close]", "Свернуть караоке"),
            (".seek", "Перемотка"),
        ] {
            attr(&child(&root, selector), "aria-label", &tr(&translate, key));
        }
        attr(
            &child(&root, "[data-action=close]"),
            "title",
            &tr(&translate, "Свернуть (Esc)"),
        );
        let lines = Lines::new(&root, translate.clone());
        let rail = child(&root, ".seek");
        let mut targets: Vec<(EventTarget, &'static str)> = vec![
            (window().into(), "storage"),
            (window().into(), "soso:settings-changed"),
            (window().into(), "keydown"),
            (window().into(), "resize"),
            (root.clone().into(), "click"),
            (root.clone().into(), "pointermove"),
            (child(&root, ".karaoke-art img").into(), "error"),
            (child(&root, ".karaoke-backdrop").into(), "error"),
            (child(&root, ".guitar-info img").into(), "error"),
            (lines.scroll.clone().into(), "wheel"),
            (lines.scroll.clone().into(), "touchmove"),
        ];
        for name in ["pointerdown", "pointermove", "pointerup", "pointercancel"] {
            targets.push((rail.clone().into(), name))
        }
        let state = Rc::new(RefCell::new(State {
            header: child(&root, ".karaoke-header"),
            elapsed: child(&root, ".elapsed"),
            root,
            rail,
            clock,
            dispatch,
            translate,
            lines,
            generation: 0,
            duration: 0.,
            playing: false,
            visible: false,
            guitar: false,
            tab: String::new(),
            preview: None,
            last_time: None,
            closing: None,
            idle_at: now() + 4000.,
            frame: None,
            callback: None,
        }));
        let weak = Rc::downgrade(&state);
        state.borrow_mut().callback = Some(Closure::new(move || {
            if let Some(state) = weak.upgrade() {
                let mut s = state.borrow_mut();
                s.frame = None;
                s.tick();
            }
        }));
        let weak = Rc::downgrade(&state);
        let listener = Closure::new(move |event: Event| {
            if let Some(state) = weak.upgrade() {
                state.borrow_mut().handle(event)
            }
        });
        for (target, name) in &targets {
            target
                .add_event_listener_with_callback(name, listener.as_ref().unchecked_ref())
                .unwrap();
        }
        PlayerView {
            state,
            listener,
            targets,
        }
    }
    pub fn slot(&self, name: &str) -> Html {
        child(
            &self.state.borrow().root,
            if name == "clip" {
                ".clip-slot"
            } else {
                ".guitar-slot"
            },
        )
    }
    pub fn cover(&self, url: &str) {
        for selector in [".karaoke-backdrop", ".karaoke-art img", ".guitar-info img"] {
            let img = child(&self.state.borrow().root, selector);
            img.set_hidden(url.is_empty());
            if url.is_empty() {
                remove(&img, "src")
            } else {
                attr(&img, "src", url)
            }
        }
        child(&self.state.borrow().root, ".cover-placeholder").set_hidden(!url.is_empty());
    }
    pub fn track(&self, title: &str, artist: &str, duration: f64, fetch: Function) {
        let mut s = self.state.borrow_mut();
        let fallback = tr(&s.translate, "Без названия");
        let unknown = tr(&s.translate, "Исполнитель");
        for selector in [".karaoke-track-info h2", ".guitar-info h3"] {
            child(&s.root, selector).set_text_content(Some(if title.is_empty() {
                &fallback
            } else {
                title
            }));
        }
        for selector in [".guitar-info p", ".karaoke-track-info p"] {
            child(&s.root, selector).set_text_content(Some(if artist.is_empty() {
                &unknown
            } else {
                artist
            }));
        }
        s.generation += 1;
        s.last_time = None;
        s.preview = None;
        s.lines.reset(!title.is_empty());
        if title.is_empty() {
            return;
        }
        let title = title.to_owned();
        let artist = artist.to_owned();
        let generation = s.generation;
        let weak = Rc::downgrade(&self.state);
        spawn_local(async move {
            if !weak
                .upgrade()
                .is_some_and(|s| s.borrow().generation == generation)
            {
                return;
            }
            let raw = fetch
                .call3(
                    &JsValue::NULL,
                    &title.into(),
                    &artist.into(),
                    &duration.into(),
                )
                .unwrap_or(JsValue::NULL);
            let result = JsFuture::from(Promise::resolve(&raw)).await;
            let Some(state) = weak.upgrade() else { return };
            let mut s = state.borrow_mut();
            if s.generation != generation {
                return;
            }
            let lines = result
                .ok()
                .and_then(|v| JSON::stringify(&v).ok())
                .and_then(|v| v.as_string())
                .and_then(|v| serde_json::from_str(&v).ok())
                .unwrap_or_default();
            s.lines.load(lines);
            s.last_time = None;
            s.tick();
        });
    }
    pub fn guitar(&self, active: bool, available: bool, tab: String) {
        let mut s = self.state.borrow_mut();
        child(&s.root, ".modes").set_hidden(!available && !active);
        attr(
            &s.root,
            "data-mode",
            if active { "guitar" } else { "lyrics" },
        );
        s.guitar = active;
        s.tab = tab;
        s.refresh_tab();
        s.reveal();
        s.tick();
        if !active {
            s.lines.layout()
        }
    }
    pub fn update(&self, duration: f64, playing: bool, visible: bool, can_skip: bool) {
        let mut s = self.state.borrow_mut();
        if s.playing != playing || !s.root.has_attribute("data-playing") {
            s.playing = playing;
            s.reveal();
            attr(
                &s.root,
                "data-playing",
                if playing { "true" } else { "false" },
            );
            for selector in [".karaoke-play", ".guitar-info[data-action=toggle]"] {
                let button = child(&s.root, selector);
                attr(
                    &button,
                    "aria-label",
                    &tr(
                        &s.translate,
                        if playing {
                            "Пауза"
                        } else {
                            "Воспроизвести"
                        },
                    ),
                );
                attr(
                    &button,
                    "title",
                    &tr(
                        &s.translate,
                        if playing {
                            "Пауза (Пробел)"
                        } else {
                            "Воспроизвести (Пробел)"
                        },
                    ),
                );
            }
        }
        if s.duration != duration {
            s.duration = duration.max(0.);
            s.last_time = None;
            attr(&s.rail, "aria-valuemax", &s.duration.to_string());
            child(&s.root, ".duration").set_text_content(Some(&stamp(duration)));
        }
        for selector in ["[data-action=prev]", "[data-action=next]"] {
            let button = child(&s.root, selector);
            if can_skip {
                remove(&button, "disabled")
            } else {
                attr(&button, "disabled", "")
            }
        }
        s.visible = visible;
        s.tick();
    }
}

impl Drop for PlayerView {
    fn drop(&mut self) {
        for (target, name) in &self.targets {
            let _ = target
                .remove_event_listener_with_callback(name, self.listener.as_ref().unchecked_ref());
        }
        let state = self.state.borrow();
        if let Some(id) = state.frame {
            let _ = window().cancel_animation_frame(id);
        }
        state.root.remove();
    }
}
