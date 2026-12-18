use crate::{dispatch_packet, recommendations::wave_memory_ttl, wave_learning::Models};
use serde_json::{json, Value};
use std::cell::RefCell;

struct Entry {
    id: String,
    track: Value,
    at: f64,
    seconds: Option<f64>,
}

impl Entry {
    fn new(input: &Value, at: f64, seconds: Option<f64>) -> Option<Self> {
        let track = input.get("track")?.as_object()?;
        Some(Self {
            id: input["id"].as_str()?.to_owned(),
            track: json!(track),
            at,
            seconds,
        })
    }

    fn played_ttl(&self) -> f64 {
        wave_memory_ttl(
            self.seconds.unwrap_or_default(),
            self.track["duration"].as_f64().unwrap_or(f64::NAN),
        )
    }

    fn stored(&self) -> Value {
        let mut row = json!({ "track": self.track, "at": self.at });
        if let Some(seconds) = self.seconds {
            row["seconds"] = json!(seconds)
        }
        row
    }
}

struct Memory {
    played: Vec<Entry>,
    offered: Vec<Entry>,
    openings: Vec<Entry>,
    history_ttl: f64,
    played_limit: usize,
    offered_limit: usize,
    offer_ttl: f64,
    last_observation: Option<(String, f64, f64)>,
}

impl Memory {
    fn load(request: &Value, now: f64) -> Option<Self> {
        let played_limit = usize::try_from(request["playedLimit"].as_u64()?).ok()?;
        let offered_limit = usize::try_from(request["offeredLimit"].as_u64()?).ok()?;
        let offer_ttl = request["offerTtl"].as_f64()?;
        let history_ttl = request["historyTtl"].as_f64().unwrap_or(offer_ttl);
        let restore = |name, limit, ttl| {
            let rows = request[name]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            rows[rows.len().saturating_sub(limit)..]
                .iter()
                .filter_map(|row| {
                    let at = row["at"].as_f64()?;
                    let entry = Entry::new(row, at, row["seconds"].as_f64())?;
                    (at <= now + 60_000.0 && ttl > 0.0 && now - at <= ttl).then_some(entry)
                })
                .collect()
        };
        Some(Self {
            played: restore("played", played_limit, history_ttl),
            offered: restore("offered", offered_limit, offer_ttl),
            openings: restore("openings", 40, history_ttl),
            history_ttl,
            played_limit,
            offered_limit,
            offer_ttl,
            last_observation: None,
        })
    }

    fn prune(&mut self, now: f64) {
        // Keep expired listens as soft rotation evidence, never as a week-long ban.
        self.played
            .retain(|entry| now - entry.at <= self.history_ttl);
        self.openings
            .retain(|entry| now - entry.at <= self.history_ttl);
        self.openings
            .drain(..self.openings.len().saturating_sub(40));
        self.offered
            .retain(|entry| now - entry.at <= self.offer_ttl);
        self.played
            .drain(..self.played.len().saturating_sub(self.played_limit));
        self.offered
            .drain(..self.offered.len().saturating_sub(self.offered_limit));
    }

    fn snapshot(&mut self, now: f64) -> Value {
        self.prune(now);
        let played: Vec<_> = self.played.iter().map(Entry::stored).collect();
        let offered: Vec<_> = self.offered.iter().map(Entry::stored).collect();
        let openings: Vec<_> = self.openings.iter().map(Entry::stored).collect();
        json!({ "version": 1, "played": played, "offered": offered, "openings": openings })
    }

    fn remember_playback(&mut self, request: &Value, now: f64) -> Option<Value> {
        let seconds = request["seconds"].as_f64()?;
        let duration = request["duration"].as_f64().unwrap_or(f64::NAN);
        let ttl = wave_memory_ttl(seconds, duration);
        if ttl <= 0.0 {
            return None;
        }
        let entry = Entry::new(&request["entry"], now, Some(seconds))?;
        if request["force"] != true
            && self
                .last_observation
                .as_ref()
                .is_some_and(|(id, at, last)| {
                    *id == entry.id && now - at < 10_000.0 && seconds >= *last
                })
        {
            return None;
        }
        self.last_observation = Some((entry.id.clone(), now, seconds));
        self.offered.retain(|previous| previous.id != entry.id);
        let previous = self
            .played
            .iter()
            .position(|old| old.id == entry.id)
            .map(|index| self.played.remove(index));
        self.played.retain(|previous| previous.id != entry.id);
        self.played.push(
            previous
                .filter(|old| old.at + old.played_ttl() > now + ttl)
                .unwrap_or(entry),
        );
        Some(self.snapshot(now))
    }

    fn remember_offers(&mut self, tracks: &[Value], now: f64, opening: bool) -> Value {
        if opening {
            // Newest last. Keep the lead song last even in a tiny exhausted catalogue.
            for track in tracks.iter().take(5).rev() {
                if let Some(entry) = Entry::new(track, now, None) {
                    self.openings.retain(|old| old.id != entry.id);
                    self.openings.push(entry);
                }
            }
        }
        self.prune(now);
        for track in tracks.iter().take(25) {
            let Some(entry) = Entry::new(track, now, None) else {
                continue;
            };
            if self.played.iter().any(|heard| heard.id == entry.id) {
                continue;
            }
            self.offered.retain(|previous| previous.id != entry.id);
            self.offered.push(entry);
        }
        self.snapshot(now)
    }
}

thread_local! {
    static MODELS: RefCell<Models<Memory>> = RefCell::default();
}

fn command(bytes: &[u8]) -> Option<Vec<u8>> {
    let request: Value = serde_json::from_slice(bytes).ok()?;
    let now = request["now"].as_f64().unwrap_or_default();
    let op = request["op"].as_str()?;
    let result = MODELS.with(|models| {
        let mut models = models.borrow_mut();
        if op == "open" {
            return Some(json!(models.insert(Memory::load(&request, now)?)?));
        }
        if op == "close" {
            return models.remove(&request).map(|()| Value::Null);
        }
        let memory = models.get_mut(&request)?;
        match op {
            "played" | "offered" | "openings" | "cooled" => {
                memory.prune(now);
                let rows = match op {
                    "offered" => &memory.offered,
                    "openings" => &memory.openings,
                    _ => &memory.played,
                };
                Some(json!(rows
                    .iter()
                    .filter(|entry| match op {
                        "played" => now - entry.at <= entry.played_ttl(),
                        "cooled" => now - entry.at > entry.played_ttl(),
                        _ => true,
                    })
                    .map(|entry| &entry.track)
                    .collect::<Vec<_>>()))
            }
            "record" => Some(
                memory
                    .remember_playback(&request, now)
                    .unwrap_or(Value::Null),
            ),
            "offer" => Some(memory.remember_offers(
                request["tracks"].as_array()?,
                now,
                request["opening"] == true,
            )),
            _ => None,
        }
    })?;
    serde_json::to_vec(&result).ok()
}

#[no_mangle]
pub extern "C" fn wave_memory(length: usize) -> i32 {
    dispatch_packet(length, command)
}
