use crate::{dispatch_packet, wave_feedback};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};

const METHODS: [&str; 5] = ["radio", "similar", "genre", "artist", "liked"];
const MOODS: [&str; 6] = ["default", "energy", "chill", "discover", "mix", "favorites"];
const SOURCES: [&str; 3] = ["all", "youtube", "soundcloud"];
const MAX_BYTES: usize = 128 * 1024;
const MAX_GROUPS: usize = 64;
const MAX_EPISODES: usize = 512;
const DAY: f64 = 86_400_000.0;
const SUCCESS: f64 = 0.45;
const SKIP: f64 = -0.6;
const LIKE: f64 = 1.0;
const DISLIKE: f64 = -1.0;

pub(super) fn monthly_decay(age: f64) -> f64 {
    0.5_f64.powf(age.max(0.0) / (30.0 * DAY))
}

fn safe_integer(value: &Value) -> Option<u64> {
    let value = value.as_f64()?;
    (value.fract() == 0.0 && (0.0..=((1u64 << 53) - 1) as f64).contains(&value))
        .then_some(value as u64)
}

fn valid_id(id: &Value) -> Option<&str> {
    id.as_str().filter(|id| {
        (1..=96).contains(&id.len())
            && id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b':' | b'-'))
    })
}

fn group_offset(mood: &str, source: &str) -> Option<usize> {
    let mood = MOODS.iter().position(|&value| value == mood)?;
    let source = SOURCES.iter().position(|&value| value == source)?;
    Some((mood * SOURCES.len() + source) * METHODS.len())
}

fn group_for(event: &Value) -> Option<usize> {
    let offset = group_offset(event["mood"].as_str()?, event["selectedSource"].as_str()?)?;
    let method = event["method"].as_str()?;
    Some(offset + METHODS.iter().position(|&value| value == method)?)
}

#[derive(Clone, Copy)]
struct Aggregate {
    at: f64,
    count: f64,
    sum: f64,
}

struct Episode {
    episode_id: String,
    liked: bool,
    at: f64,
    group: Option<usize>,
    reward: Option<f64>,
}

#[derive(Default)]
struct Model {
    groups: VecDeque<(usize, Aggregate)>,
    episodes: VecDeque<(String, Episode)>,
    revision: Option<u64>,
}

fn last_rows(value: &Value, limit: usize) -> &[Value] {
    let rows = value.as_array().map(Vec::as_slice).unwrap_or_default();
    &rows[rows.len().saturating_sub(limit)..]
}

impl Model {
    fn restore(raw: &Value, stamp: f64) -> Self {
        let valid_time = |value: &Value| {
            safe_integer(value)
                .map(|time| time as f64)
                .filter(|time| *time <= stamp + 60_000.0)
        };
        let mut model = Self::default();
        let Some(saved) = raw
            .as_str()
            .filter(|raw| raw.len() <= MAX_BYTES)
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        else {
            return model;
        };
        let Some(revision) = safe_integer(&saved["revision"]).filter(|_| saved["version"] == 2)
        else {
            return model;
        };
        model.revision = Some(revision);
        for row in last_rows(&saved["groups"], MAX_GROUPS) {
            let Some(id) = safe_integer(&row[0])
                .filter(|&id| id < (METHODS.len() * MOODS.len() * SOURCES.len()) as u64)
            else {
                continue;
            };
            let id = id as usize;
            let (Some(at), Some(count), Some(sum)) =
                (valid_time(&row[1]), row[2].as_f64(), row[3].as_f64())
            else {
                continue;
            };
            if count <= 0.0 || count > 1e6 || sum.abs() > count {
                continue;
            }
            let aggregate = Aggregate { at, count, sum };
            if let Some((_, entry)) = model.groups.iter_mut().find(|(key, _)| *key == id) {
                *entry = aggregate;
            } else {
                model.groups.push_back((id, aggregate));
            }
        }
        for row in last_rows(&saved["episodes"], MAX_EPISODES) {
            let (Some(id), Some(episode_id), Some(at), Some(reward), Some(liked)) = (
                valid_id(&row[0]),
                valid_id(&row[1]),
                valid_time(&row[2]),
                row[4].as_f64(),
                row[5].as_bool(),
            ) else {
                continue;
            };
            let group = if row.get(3) == Some(&Value::Null) {
                None
            } else {
                let Some(group) = safe_integer(&row[3])
                    .and_then(|id| usize::try_from(id).ok())
                    .filter(|&id| model.groups.iter().any(|(key, _)| *key == id))
                else {
                    continue;
                };
                Some(group)
            };
            if ![DISLIKE, SKIP, 0.0, SUCCESS, LIKE].contains(&reward) {
                continue;
            }
            let episode = Episode {
                episode_id: episode_id.to_owned(),
                at,
                group,
                reward: Some(reward),
                liked,
            };
            if let Some((_, entry)) = model.episodes.iter_mut().find(|(key, _)| key == id) {
                *entry = episode;
            } else {
                model.episodes.push_back((id.to_owned(), episode));
            }
        }
        model
    }

    fn snapshot(&self) -> Value {
        let groups: Vec<_> = self
            .groups
            .iter()
            .map(|(key, group)| json!([key, group.at, group.count, group.sum]))
            .collect();
        let episodes: Vec<_> = self
            .episodes
            .iter()
            .filter_map(|(id, episode)| {
                let reward = episode.reward?;
                Some(json!([
                    id,
                    episode.episode_id,
                    episode.at,
                    episode.group,
                    reward,
                    episode.liked
                ]))
            })
            .collect();
        json!({ "version": 2, "revision": self.revision, "groups": groups, "episodes": episodes })
    }

    fn sync(&mut self, revision: &Value) -> bool {
        let Some(revision) = safe_integer(revision) else {
            return false;
        };
        if self.revision == Some(revision) {
            return false;
        }
        self.revision = Some(revision);
        self.groups.clear();
        self.episodes.clear();
        true
    }

    fn add(&mut self, id: usize, count: f64, sum: f64, at: f64, now: f64) {
        let previous = self
            .groups
            .iter()
            .position(|(key, _)| *key == id)
            .and_then(|index| self.groups.remove(index))
            .map(|(_, aggregate)| aggregate);
        if previous.is_none() && count == 0.0 {
            return;
        }
        let previous = previous.unwrap_or(Aggregate {
            at: 0.0,
            count: 0.0,
            sum: 0.0,
        });
        let stamp = at.max(now).max(previous.at);
        let old_weight = monthly_decay(stamp - previous.at);
        let weight = monthly_decay(stamp - at);
        let total = previous.count * old_weight + count * weight;
        let reward = previous.sum * old_weight + sum * weight;
        let scale = (1e6 / total).min(1.0);
        self.groups.push_back((
            id,
            Aggregate {
                at: stamp,
                count: total * scale,
                sum: reward.clamp(-total, total) * scale,
            },
        ));
        if self.groups.len() > MAX_GROUPS {
            let (evicted, _) = self.groups.pop_front().unwrap();
            for (_, episode) in &mut self.episodes {
                if episode.group == Some(evicted) {
                    episode.group = None
                }
            }
        }
    }

    fn react(&mut self, index: usize, event: &Value, now: f64) -> bool {
        let episode = &mut self.episodes[index].1;
        let disliked = event["event"] == "disliked";
        if disliked && episode.reward == Some(DISLIKE) || !disliked && episode.liked {
            return false;
        }
        if disliked {
            let Some(group) = episode.group.or_else(|| group_for(event)) else {
                return false;
            };
            let update = match episode.reward {
                None => {
                    episode.at = now;
                    episode.group = Some(group);
                    Some((group, 1.0, DISLIKE, now))
                }
                Some(reward) => episode
                    .group
                    .map(|group| (group, 0.0, DISLIKE - reward, episode.at)),
            };
            episode.liked = false;
            episode.reward = Some(DISLIKE);
            if let Some((group, count, sum, at)) = update {
                self.add(group, count, sum, at, now)
            }
            return true;
        }
        episode.liked = true;
        if let (Some(reward), Some(group)) = (episode.reward, episode.group) {
            let at = episode.at;
            episode.reward = Some(LIKE);
            self.add(group, 0.0, LIKE - reward, at, now);
            return true;
        }
        false
    }

    fn observe(&mut self, event: &Value, now: f64) -> bool {
        if safe_integer(&event["tasteRevision"]) != self.revision
            || event["methods"]
                .as_array()
                .is_some_and(|methods| methods.len() > 1)
        {
            return false;
        }
        let Some(id) = valid_id(&event["recommendationId"]) else {
            return false;
        };
        let index = self.episodes.iter().position(|(key, _)| key == id);
        let kind = event["event"].as_str().unwrap_or_default();
        if matches!(kind, "liked" | "disliked") {
            return index.is_some_and(|index| self.react(index, event, now));
        }
        let (Some(episode_id), Some(group)) = (valid_id(&event["episodeId"]), group_for(event))
        else {
            return false;
        };
        if kind == "started" {
            if index.is_none() {
                if self.episodes.len() >= MAX_EPISODES {
                    self.episodes.pop_front();
                }
                self.episodes.push_back((
                    id.to_owned(),
                    Episode {
                        episode_id: episode_id.to_owned(),
                        at: now,
                        liked: false,
                        group: None,
                        reward: None,
                    },
                ));
            }
            return false;
        }

        let Some(index) = index else { return false };
        let episode = &mut self.episodes[index].1;
        if kind != "outcome" || episode.episode_id != episode_id || episode.reward.is_some() {
            return false;
        }
        let reason = match event["reason"].as_str() {
            Some("skip") => Some(0),
            Some("ended") => Some(1),
            _ => None,
        };
        let seconds = event["playedSeconds"].as_f64().filter(|&time| time >= 0.5);
        let (Some(reason), Some(seconds)) = (reason, seconds) else {
            self.episodes.remove(index);
            return false;
        };
        let mood = (group / (SOURCES.len() * METHODS.len())) as u32;
        let reaction = wave_feedback(
            seconds,
            event["durationSeconds"].as_f64().unwrap_or_default(),
            reason,
            mood,
        );
        let reward = if episode.liked {
            LIKE
        } else if reaction > 0.0 {
            SUCCESS
        } else if reaction < 0.0 {
            SKIP
        } else {
            0.0
        };
        episode.at = now;
        episode.group = Some(group);
        episode.reward = Some(reward);
        self.add(group, 1.0, reward, now, now);
        true
    }

    fn scores(&self, mood: &str, source: &str, now: f64) -> Option<Map<String, Value>> {
        let offset = group_offset(mood, source)?;
        let mut scores = Map::new();
        for (index, method) in METHODS.iter().enumerate() {
            let Some((_, group)) = self.groups.iter().find(|(key, _)| *key == offset + index)
            else {
                continue;
            };
            let weight = monthly_decay(now - group.at);
            let count = group.count * weight;
            if count >= 5.0 {
                scores.insert(
                    (*method).to_owned(),
                    json!(group.sum * weight / (count + 6.0)),
                );
            }
        }
        (!scores.is_empty()).then_some(scores)
    }
}

pub(super) struct Models<T> {
    next: u32,
    open: HashMap<u32, T>,
}

impl<T> Default for Models<T> {
    fn default() -> Self {
        Self {
            next: 0,
            open: HashMap::new(),
        }
    }
}

impl<T> Models<T> {
    pub(super) fn insert(&mut self, model: T) -> Option<u32> {
        self.next = self.next.checked_add(1)?;
        self.open.insert(self.next, model);
        Some(self.next)
    }

    pub(super) fn get_mut(&mut self, request: &Value) -> Option<&mut T> {
        self.open
            .get_mut(&u32::try_from(request["handle"].as_u64()?).ok()?)
    }

    pub(super) fn remove(&mut self, request: &Value) -> Option<()> {
        self.open
            .remove(&u32::try_from(request["handle"].as_u64()?).ok()?);
        Some(())
    }
}

thread_local! {
    static MODELS: RefCell<Models<Model>> = RefCell::default();
}

fn command(bytes: &[u8]) -> Option<Vec<u8>> {
    let request: Value = serde_json::from_slice(bytes).ok()?;
    let now = request["now"].as_f64().unwrap_or_default();
    let operation = request["op"].as_str()?;
    let result = MODELS.with(|models| {
        let mut models = models.borrow_mut();
        match operation {
            "open" => return Some(json!(models.insert(Model::restore(&request["saved"], now))?)),
            "close" => return models.remove(&request).map(|()| Value::Null),
            _ => {}
        }
        let model = models.get_mut(&request)?;
        let revision = &request["revision"];
        match operation {
            "snapshot" => {
                let raw = serde_json::to_string(&model.snapshot()).ok()?;
                Some(if raw.len() <= MAX_BYTES {
                    json!(raw)
                } else {
                    Value::Null
                })
            }
            "sync" => Some(json!(model.sync(revision))),
            "observe" => {
                let dirty = model.sync(revision);
                let observed = !revision.as_f64().is_some_and(|n| n < 0.0)
                    && model.observe(&request["event"], now);
                Some(json!(dirty || observed))
            }
            "scores" => {
                let dirty = model.sync(revision);
                let scores = if revision.as_f64().is_some_and(|n| n < 0.0) {
                    None
                } else {
                    model.scores(request["mood"].as_str()?, request["source"].as_str()?, now)
                };
                Some(json!({ "dirty": dirty, "scores": scores }))
            }
            _ => None,
        }
    })?;
    serde_json::to_vec(&result).ok()
}

#[no_mangle]
pub extern "C" fn wave_learning(length: usize) -> i32 {
    dispatch_packet(length, command)
}
