use crate::dispatch_packet;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;

#[derive(Default, Deserialize, Serialize)]
struct Refresh {
    skipped: VecDeque<(String, f64, f64)>,
    skip_rate: f64,
    last: Option<String>,
    refreshed_at: Option<f64>,
}

impl Refresh {
    fn observe(&mut self, visit: Visit) -> bool {
        let Visit {
            id,
            seconds,
            duration,
            reason,
            now,
            cooldown,
        } = visit;
        let Some(seconds) = seconds.filter(|&seconds| seconds >= 0.5) else {
            return false;
        };
        if matches!(reason.as_str(), "error" | "interrupted") || self.last.as_ref() == Some(&id) {
            return false;
        }
        let threshold = duration
            .filter(|&duration| duration > 0.0)
            .map(|duration| (duration * 0.15).min(25.0))
            .unwrap_or(15.0);
        self.last = Some(id.clone());
        let early = reason == "skip" && seconds < threshold;
        // A listener who regularly samples tracks needs more evidence for a new
        // network request. Measure against their habit before learning this visit.
        let required = 2.0 + 1.5 * self.skip_rate;
        if !early {
            self.skip_rate *= 0.9;
            self.skipped.clear();
            return false;
        }
        if self.skipped.iter().any(|(key, _, _)| *key == id) {
            return false;
        }
        self.skip_rate += 0.1 * (1.0 - self.skip_rate);
        let weight = 1.0 - (seconds / threshold).powi(2);
        self.skipped.push_back((id, weight, now));
        if self.skipped.len() > 32 {
            self.skipped.pop_front();
        }
        if self.refreshed_at.is_some_and(|at| now - at < cooldown) {
            return false;
        }
        let pressure: f64 = self
            .skipped
            .iter()
            .map(|(_, weight, at)| weight * (-((now - at).max(0.0)) / 120_000.0).exp())
            .sum();
        if pressure < required {
            return false;
        }
        self.refreshed_at = Some(now);
        self.skipped.clear();
        true
    }
}

#[derive(Deserialize)]
struct Visit {
    id: String,
    seconds: Option<f64>,
    duration: Option<f64>,
    reason: String,
    now: f64,
    cooldown: f64,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Observe {
        state: Option<Refresh>,
        visit: Visit,
    },
    Accept {
        state: Option<Refresh>,
    },
    Slots {
        wave: Vec<bool>,
        current: i64,
        announced: i64,
        experiment: bool,
        pending_limit: i64,
        replacements: usize,
    },
}

fn command(bytes: &[u8]) -> Option<Vec<u8>> {
    let response = match serde_json::from_slice(bytes).ok()? {
        Request::Observe { state, visit } => {
            let mut state = state.unwrap_or_default();
            let refresh = state.observe(visit);
            json!({ "state": state, "refresh": refresh })
        }
        Request::Accept { state } => {
            let mut state = state.unwrap_or_default();
            state.skipped.clear();
            serde_json::to_value(state).ok()?
        }
        Request::Slots {
            wave,
            current,
            announced,
            experiment,
            pending_limit,
            replacements,
        } => {
            if !experiment
                || (wave.len() as i64)
                    .saturating_sub(current)
                    .saturating_sub(1)
                    < pending_limit
            {
                return serde_json::to_vec(&Vec::<Value>::new()).ok();
            }
            let first =
                (current.saturating_add(1).max(announced).saturating_add(1)).max(0) as usize;
            json!(wave
                .into_iter()
                .enumerate()
                .skip(first)
                .filter_map(|(i, wave)| wave.then_some(i))
                .take(replacements)
                .collect::<Vec<_>>())
        }
    };
    serde_json::to_vec(&response).ok()
}

#[no_mangle]
pub extern "C" fn wave_refresh(length: usize) -> i32 {
    dispatch_packet(length, command)
}
