#[cfg(target_arch = "wasm32")]
mod lines;
pub mod lyrics;
pub mod timeline;
#[cfg(target_arch = "wasm32")]
mod view;
pub mod wait;
#[cfg(all(target_arch = "wasm32", feature = "probes"))]
mod probes {
    use super::*;
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen]
    pub fn parse_request(input: &str) -> String {
        String::from_utf8(lyrics::run(input.as_bytes()).unwrap()).unwrap()
    }
    #[wasm_bindgen]
    pub fn inspect_timeline(input: &str) -> String {
        let lines: Vec<lyrics::Line> = serde_json::from_str(input).unwrap();
        serde_json::to_string(&timeline::timeline(&lines)).unwrap()
    }
    #[wasm_bindgen]
    pub fn inspect_wait(time: f64, next: f64, active: bool) -> String {
        serde_json::to_string(&wait::frame(time, next, active)).unwrap()
    }
}
