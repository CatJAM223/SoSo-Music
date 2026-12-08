use crate::dispatch_packet;
use crate::wave_learning::{monthly_decay, Models};
use serde::Serialize;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

const MAX_AGE_MS: f64 = 90.0 * 86_400_000.0;
const MAX_ANCHORS: usize = 96;

struct Anchor {
    track: Value,
    recording: String,
    evidence: String,
    score: f64,
    positives: u32,
    explicit: bool,
    at: f64,
}

impl Anchor {
    fn new(input: &Value, score: f64, positives: u32, explicit: bool, at: f64) -> Option<Self> {
        Some(Self {
            track: input
                .get("track")?
                .as_object()
                .map(|_| input["track"].clone())?,
            recording: input["recording"].as_str()?.to_owned(),
            evidence: input["evidence"].as_str()?.to_owned(),
            score,
            positives,
            explicit,
            at,
        })
    }

    fn strength(&self, stamp: f64) -> f64 {
        self.score * monthly_decay(stamp - self.at)
    }
}

struct Observation {
    recording: String,
    reaction: f64,
    novelty: f64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metrics {
    observations: u64,
    early_skips: u64,
    successful_listens: u64,
    liked: u64,
    discoveries: u64,
}

impl Metrics {
    fn restore(saved: &Value) -> Self {
        let count = |key| {
            saved[key]
                .as_f64()
                .unwrap_or_default()
                .floor()
                .clamp(0.0, 1e9) as u64
        };
        Self {
            observations: count("observations"),
            early_skips: count("earlySkips"),
            successful_listens: count("successfulListens"),
            liked: count("liked"),
            discoveries: count("discoveries"),
        }
    }
}

struct Model {
    anchors: Vec<Anchor>,
    observed: HashMap<String, Vec<Observation>>,
    activity_at: f64,
    idle_ms: f64,
    metrics: Metrics,
}

impl Model {
    fn restore(request: &Value, now: f64) -> Self {
        let mut model = Self {
            anchors: Vec::new(),
            observed: HashMap::new(),
            activity_at: now,
            idle_ms: request["idleMs"].as_f64().unwrap_or_default(),
            metrics: Metrics::restore(&request["metrics"]),
        };
        let mut seen = HashSet::new();
        if let Some(anchors) = request["anchors"].as_array() {
            for input in anchors.iter().take(MAX_ANCHORS) {
                let (Some(at), Some(score), Some(key)) = (
                    input["at"].as_f64(),
                    input["score"].as_f64(),
                    input["restoreKey"].as_str(),
                ) else {
                    continue;
                };
                if score <= 0.0 || at > now + 60_000.0 || seen.contains(key) {
                    continue;
                }
                let positives = input["positives"]
                    .as_f64()
                    .unwrap_or_default()
                    .floor()
                    .clamp(0.0, 100.0) as u32;
                let explicit = input["explicit"] == true;
                if let Some(anchor) = Anchor::new(input, score.min(4.0), positives, explicit, at) {
                    seen.insert(key);
                    model.anchors.push(anchor);
                }
            }
        }
        model.prune(now);
        model
    }

    fn prune(&mut self, now: f64) {
        self.anchors
            .retain(|anchor| now - anchor.at <= MAX_AGE_MS && anchor.strength(now) >= 0.05);
        self.anchors
            .sort_by(|a, b| b.strength(now).total_cmp(&a.strength(now)));
        self.anchors.truncate(MAX_ANCHORS);
    }

    fn touch(&mut self, now: f64) -> bool {
        let stale = now - self.activity_at >= self.idle_ms;
        if stale {
            self.observed.clear()
        }
        self.activity_at = now;
        stale
    }

    fn record(&mut self, request: &Value, now: f64) -> Option<Value> {
        let Some(reaction) = request["reaction"].as_f64().filter(|&value| value != 0.0) else {
            return Some(Value::Null);
        };
        let Some(mut anchor) = Anchor::new(&request["anchor"], 0.0, 0, false, now) else {
            return Some(Value::Null);
        };
        let mood = request["mood"].as_str()?;
        let kind = request["kind"].as_str()?;
        let novelty = request["novelty"].as_f64().unwrap_or_default();
        let bounded = reaction.clamp(-1.0, 1.0);
        self.touch(now);
        let already_accepted = self
            .observed
            .values()
            .flatten()
            .any(|entry| entry.recording == anchor.recording && entry.reaction > 0.0);
        let observations = self.observed.entry(mood.to_owned()).or_default();
        observations.retain(|entry| entry.recording != anchor.recording);
        observations.push(Observation {
            recording: anchor.recording.clone(),
            reaction: bounded,
            novelty,
        });
        if observations.len() > 16 {
            observations.remove(0);
        }

        let existing = self
            .anchors
            .iter()
            .position(|old| old.evidence == anchor.evidence);
        if bounded > 0.0 {
            let previous = existing.map(|index| self.anchors.remove(index));
            anchor.score = (previous
                .as_ref()
                .map(|a| a.strength(now))
                .unwrap_or_default()
                + bounded)
                .min(4.0);
            anchor.positives =
                (previous.as_ref().map(|a| a.positives).unwrap_or_default() + 1).min(100);
            anchor.explicit = kind == "like" || previous.is_some_and(|a| a.explicit);
            self.anchors.push(anchor);
        } else if let Some(index) = existing {
            let previous = &mut self.anchors[index];
            let weight = if kind == "dislike" { 1.0 } else { 0.25 };
            previous.score = (previous.strength(now) + bounded * weight).max(0.0);
            previous.at = now;
            if kind == "dislike" {
                previous.explicit = false
            }
        }
        self.metrics.observations += 1;
        self.metrics.early_skips += u64::from(kind == "listen" && bounded < 0.0);
        self.metrics.successful_listens += u64::from(kind == "listen" && bounded > 0.0);
        self.metrics.liked += u64::from(kind == "like");
        self.metrics.discoveries += u64::from(bounded > 0.0 && novelty != 0.0 && !already_accepted);
        self.prune(now);
        Some(self.snapshot())
    }

    fn snapshot(&self) -> Value {
        let anchors: Vec<_> = self
            .anchors
            .iter()
            .map(|anchor| {
                json!({
                    "track": anchor.track,
                    "score": anchor.score,
                    "at": anchor.at,
                    "explicit": anchor.explicit,
                    "positives": anchor.positives,
                })
            })
            .collect();
        json!({ "version": 1, "anchors": anchors, "metrics": self.metrics })
    }

    fn candidates(&mut self, now: f64) -> Value {
        self.prune(now);
        json!(self
            .anchors
            .iter()
            .map(|anchor| &anchor.track)
            .collect::<Vec<_>>())
    }

    fn learned(&self, metadata: &[Value], now: f64) -> Value {
        let mut seen = HashSet::new();
        let evidence = self
            .anchors
            .iter()
            .zip(metadata)
            .filter(|(anchor, candidate)| {
                candidate.is_object()
                    && anchor.strength(now) >= 0.15
                    && seen.insert(&anchor.recording)
            })
            .collect::<Vec<_>>();
        let mut style_counts = HashMap::new();
        let mut artist_counts = HashMap::new();
        fn styles(candidate: &Value) -> &[Value] {
            candidate["styles"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default()
        }
        for (_, candidate) in &evidence {
            for style in styles(candidate).iter().filter_map(Value::as_str) {
                *style_counts.entry(style).or_insert(0) += 1;
            }
            if let Some(artist) = candidate["artist"]
                .as_str()
                .filter(|artist| !artist.is_empty())
            {
                *artist_counts.entry(artist).or_insert(0) += 1;
            }
        }
        let mut selected = Vec::new();
        let mut selected_artists = HashMap::new();
        for (anchor, candidate) in evidence {
            let artist = candidate["artist"].as_str().unwrap_or_default();
            let corroborated = artist_counts.get(artist).copied().unwrap_or_default() >= 2
                || styles(candidate)
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|style| style_counts.get(style).copied().unwrap_or_default() >= 2);
            if !anchor.explicit && anchor.positives < 2 && !corroborated {
                continue;
            }
            if !artist.is_empty() {
                let count = selected_artists.entry(artist).or_insert(0);
                if *count >= 2 {
                    continue;
                }
                *count += 1;
            }
            selected.push(&anchor.track);
            if selected.len() >= 48 {
                break;
            }
        }
        json!(selected)
    }

    fn discovery_adjustment(&self, mood: &str) -> f64 {
        let Some(observations) = self.observed.get(mood) else {
            return 0.0;
        };
        if observations
            .iter()
            .filter(|entry| entry.novelty != 0.0)
            .count()
            < 3
        {
            return 0.0;
        }
        let (mut total, mut weight) = (0.0, 0.0);
        for (index, entry) in observations.iter().rev().enumerate() {
            if entry.novelty == 0.0 {
                continue;
            }
            let recency = 0.86_f64.powi(index as i32) * entry.novelty;
            let confidence = if entry.reaction > 0.0 {
                0.7 + entry.reaction
            } else {
                0.4 + entry.reaction.abs()
            }
            .min(1.5);
            total += entry.reaction.signum() * confidence * recency;
            weight += confidence * recency;
        }
        let mut adjustment = (total / (weight + 3.0)) * 0.3;
        if mood == "discover" && adjustment < 0.0 {
            adjustment *= 0.5
        }
        adjustment.clamp(-0.2, 0.2)
    }
}

thread_local! {
    static MODELS: RefCell<Models<Model>> = RefCell::default();
}

fn command(bytes: &[u8]) -> Option<Vec<u8>> {
    let request: Value = serde_json::from_slice(bytes).ok()?;
    let now = request["now"].as_f64().unwrap_or_default();
    let operation = request["op"].as_str()?;
    let response = MODELS.with(|models| {
        let mut models = models.borrow_mut();
        match operation {
            "open" => return Some(json!(models.insert(Model::restore(&request, now))?)),
            "close" => return models.remove(&request).map(|()| Value::Null),
            _ => {}
        }
        let model = models.get_mut(&request)?;
        match operation {
            "record" => model.record(&request, now),
            "touch" => Some(json!(model.touch(now))),
            "clear" => {
                model.observed.clear();
                Some(Value::Null)
            }
            "candidates" => Some(model.candidates(now)),
            "learned" => Some(model.learned(request["metadata"].as_array()?, now)),
            "adjustment" => Some(json!(model.discovery_adjustment(request["mood"].as_str()?))),
            "metrics" => Some(json!(model.metrics)),
            _ => None,
        }
    })?;
    serde_json::to_vec(&response).ok()
}

#[no_mangle]
pub extern "C" fn wave_preferences(length: usize) -> i32 {
    dispatch_packet(length, command)
}
