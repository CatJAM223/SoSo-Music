use super::view::{attr, child, remove, tr};
use crate::lyrics::{match_chords, Line};
use crate::{
    timeline::{active, timeline, Row},
    wait,
};
use js_sys::Function;
use wasm_bindgen::JsCast;
use web_sys::{HtmlElement as Html, ScrollBehavior, ScrollToOptions};

fn append(parent: &Html, tag: &str, class: &str) -> Html {
    let node: Html = parent
        .owner_document()
        .unwrap()
        .create_element(tag)
        .unwrap()
        .unchecked_into();
    node.set_class_name(class);
    parent.append_child(&node).unwrap();
    node
}

fn paint_wait(node: &Html, time: f64, next: f64, running: bool, translate: &Function) {
    let frame = wait::frame(time, next, running);
    let cue = child(node, ".karaoke-wait");
    attr(&cue, "data-active", if running { "true" } else { "false" });
    attr(&cue, "data-phase", frame.phase);
    let digit = frame.digit.map(|d| d.to_string());
    if cue.get_attribute("data-countdown") != digit || !cue.has_attribute("aria-label") {
        let label = if let Some(d) = digit.as_ref() {
            attr(&cue, "data-countdown", d);
            tr(translate, "До следующей строки: {0}").replace("{0}", d)
        } else {
            remove(&cue, "data-countdown");
            tr(translate, "Инструментальный фрагмент")
        };
        attr(&cue, "aria-label", &label);
        child(&cue, "span").set_text_content(Some(digit.as_deref().unwrap_or("• • •")));
    }
    attr(
        &child(&cue, "svg"),
        "stroke-width",
        &frame.stroke_width.to_string(),
    );
    let path = child(&cue, "path");
    attr(&path, "d", frame.paths.first().map_or("", String::as_str));
    for (name, value) in [
        ("stroke-dasharray", frame.stroke_dasharray),
        (
            "stroke-dashoffset",
            frame.stroke_dashoffset.map(|d| d.to_string()),
        ),
    ] {
        if let Some(value) = value {
            attr(&path, name, &value)
        } else {
            remove(&path, name)
        }
    }
}

pub struct Lines {
    pub scroll: Html,
    content: Html,
    button: Html,
    translate: Function,
    rows: Vec<Row>,
    nodes: Vec<Html>,
    words: Vec<(Html, i32)>,
    index: Option<usize>,
    follow: bool,
    tab: String,
}

impl Lines {
    pub fn new(root: &Html, translate: Function) -> Self {
        Self {
            scroll: child(root, ".karaoke-lyrics-scroll"),
            content: child(root, ".karaoke-lines"),
            button: child(root, "[data-action=follow]"),
            translate,
            rows: vec![],
            nodes: vec![],
            words: vec![],
            index: None,
            follow: true,
            tab: String::new(),
        }
    }

    pub fn reset(&mut self, loading: bool) {
        self.rows.clear();
        self.nodes.clear();
        self.words.clear();
        self.index = None;
        self.follow(true);
        self.scroll.set_scroll_top(0);
        self.content.set_text_content(None);
        let status = append(&self.content, "div", "text-center py-24 font-bold");
        attr(&status, "role", "status");
        status.set_text_content(Some(&tr(
            &self.translate,
            if loading {
                "Синхронизация текста..."
            } else {
                "Текст песни пока не найден"
            },
        )));
    }

    pub fn load(&mut self, lines: Vec<Line>) {
        if lines.is_empty() {
            self.reset(false);
            return;
        }
        self.rows = timeline(&lines);
        self.render();
    }

    pub fn set_tab(&mut self, tab: String) {
        if tab != self.tab {
            self.tab = tab;
            if !self.rows.is_empty() {
                self.render()
            }
        }
    }

    fn render(&mut self) {
        self.nodes.clear();
        self.words.clear();
        self.index = None;
        self.content.set_text_content(None);
        let chords = if self.tab.is_empty() {
            vec![]
        } else {
            match_chords(
                self.rows.iter().map(|r| r.text.clone()).collect(),
                &self.tab,
            )
        };
        for (i, row) in self.rows.iter().enumerate() {
            let node = append(
                &self.content,
                "div",
                if row.is_instrumental_break {
                    "break-row py-3.5 flex items-center pl-1"
                } else if row.time < 0. {
                    "karaoke-plain"
                } else {
                    "karaoke-line"
                },
            );
            attr(&node, "data-karaoke-line", &i.to_string());
            if row.time >= 0. {
                attr(&node, "data-distance", &i.min(3).to_string())
            }
            if row.is_instrumental_break {
                node.set_inner_html(include_str!("wait.html"));
                paint_wait(&node, 0., 0., false, &self.translate);
            } else {
                attr(&node, "data-side", if row.right { "right" } else { "left" });
                if let Some(tab) = chords.get(i).filter(|s| !s.is_empty()) {
                    let badges = append(&node, "div", "flex flex-wrap gap-2 text-base");
                    for chord in tab
                        .split("[ch]")
                        .skip(1)
                        .filter_map(|s| s.split_once("[/ch]"))
                    {
                        append(
                            &badges,
                            "span",
                            "rounded-md px-2 bg-black/40 text-soso-brand",
                        )
                        .set_text_content(Some(chord.0));
                    }
                }
                append(&node, "span", "vocal").set_text_content(Some(&row.text));
            }
            self.nodes.push(node);
        }
        self.layout();
    }

    pub fn layout(&self) {
        let h = self.scroll.client_height() as f64;
        let style = self.content.style();
        let _ = style.set_property("padding-top", &format!("{}px", (h * 0.1).min(60.)));
        let _ = style.set_property("padding-bottom", &format!("{}px", (h / 2. - 20.).max(20.)));
        self.center(true);
    }

    fn center(&self, instant: bool) {
        if !self.follow {
            return;
        }
        let Some(node) = self.index.and_then(|i| self.nodes.get(i)) else {
            return;
        };
        let opts = ScrollToOptions::new();
        opts.set_top(
            (node.offset_top() as f64
                + (node.offset_height() - self.scroll.client_height()) as f64 / 2.)
                .max(0.),
        );
        if !instant && !super::view::reduced_motion() {
            opts.set_behavior(ScrollBehavior::Smooth)
        }
        self.scroll.scroll_to_with_scroll_to_options(&opts);
    }

    pub fn follow(&mut self, enable: bool) {
        if !enable && self.index.is_none() {
            return;
        }
        self.follow = enable;
        attr(
            &self.scroll,
            "data-follow",
            if enable { "true" } else { "false" },
        );
        self.button.set_hidden(enable);
        if enable {
            self.center(false)
        }
    }
    pub fn seek_time(&self, i: usize) -> Option<f64> {
        self.rows.get(i).map(|r| r.time).filter(|t| *t >= 0.)
    }

    pub fn tick(&mut self, time: f64) {
        let index = active(&self.rows, time);
        if index != self.index {
            let previous = self.index;
            if let Some(i) = previous {
                let node = &self.nodes[i];
                remove(node, "aria-current");
                if self.rows[i].is_instrumental_break {
                    paint_wait(node, 0., 0., false, &self.translate)
                } else {
                    child(node, ".vocal").set_text_content(Some(&self.rows[i].text))
                }
            }
            self.index = index;
            self.words.clear();
            // Only neighbours can change opacity. A seek may skip hundreds of lines.
            for center in [previous.unwrap_or(0), index.unwrap_or(0)] {
                for i in center.saturating_sub(2)..(center + 3).min(self.nodes.len()) {
                    attr(
                        &self.nodes[i],
                        "data-distance",
                        &i.abs_diff(index.unwrap_or(0)).min(3).to_string(),
                    );
                }
            }
            if let Some(i) = index {
                let node = &self.nodes[i];
                attr(node, "aria-current", "true");
                if !self.rows[i].words.is_empty() {
                    let text = child(node, ".vocal");
                    text.set_text_content(None);
                    for word in &self.rows[i].words {
                        let span = append(&text, "span", "karaoke-word");
                        span.set_text_content(Some(&word.word));
                        self.words.push((span, -1));
                    }
                }
                self.center(previous.is_none());
            } else if self.follow {
                self.scroll.set_scroll_top(0)
            }
        }
        let Some(i) = index else { return };
        let row = &self.rows[i];
        if row.is_instrumental_break {
            paint_wait(
                &self.nodes[i],
                time,
                self.rows[i + 1].time,
                true,
                &self.translate,
            );
        } else {
            for ((node, last), word) in self.words.iter_mut().zip(&row.words) {
                let fill = (word.fill(time - row.time) * 10000.).round() as i32;
                if *last != fill {
                    let _ = node
                        .style()
                        .set_property("--fill", &format!("{}%", fill as f64 / 100.));
                    *last = fill;
                }
            }
        }
    }
}
