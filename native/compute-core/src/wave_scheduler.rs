use crate::{dispatch_packet, wave_learning::Models};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};

struct Job {
    key: String,
    owners: usize,
    running: bool,
}

struct Scheduler {
    concurrency: f64,
    capacity: f64,
    running: usize,
    next: u32,
    queue: VecDeque<u32>,
    keys: HashMap<String, u32>,
    jobs: HashMap<u32, Job>,
}

impl Scheduler {
    fn new(concurrency: f64, capacity: f64) -> Self {
        Self {
            concurrency,
            capacity,
            running: 0,
            next: 0,
            queue: VecDeque::new(),
            keys: HashMap::new(),
            jobs: HashMap::new(),
        }
    }

    fn request(&mut self, key: &str) -> Option<Value> {
        if let Some(&id) = self.keys.get(key) {
            self.jobs.get_mut(&id)?.owners += 1;
            return Some(json!({ "action": "reuse", "id": id }));
        }
        let start = (self.running as f64) < self.concurrency;
        if !start && self.queue.len() as f64 >= self.capacity {
            return Some(json!({ "action": "full" }));
        }
        self.next = self.next.checked_add(1)?;
        let id = self.next;
        self.keys.insert(key.to_owned(), id);
        self.jobs.insert(
            id,
            Job {
                key: key.to_owned(),
                owners: 1,
                running: start,
            },
        );
        if start {
            self.running += 1
        } else {
            self.queue.push_back(id)
        }
        Some(json!({ "action": if start { "start" } else { "wait" }, "id": id }))
    }

    fn drop_owner(&mut self, id: u32) -> Option<&'static str> {
        let job = self.jobs.get_mut(&id)?;
        job.owners = job.owners.checked_sub(1)?;
        if job.owners != 0 {
            return None;
        }
        if self.keys.get(&job.key) == Some(&id) {
            self.keys.remove(&job.key);
        }
        // A cancelled request keeps its active slot until the transport actually settles.
        if job.running {
            return Some("abort");
        }
        self.jobs.remove(&id);
        self.queue.retain(|&queued| queued != id);
        Some("discard")
    }

    fn finish(&mut self, id: u32) -> Option<u32> {
        let job = self.jobs.remove(&id)?;
        if self.keys.get(&job.key) == Some(&id) {
            self.keys.remove(&job.key);
        }
        self.running -= 1;
        let next = self.queue.pop_front()?;
        self.jobs.get_mut(&next)?.running = true;
        self.running += 1;
        Some(next)
    }
}

thread_local! {
    static SCHEDULERS: RefCell<Models<Scheduler>> = RefCell::default();
}

fn command(bytes: &[u8]) -> Option<Vec<u8>> {
    let request: Value = serde_json::from_slice(bytes).ok()?;
    let op = request["op"].as_str()?;
    if op == "artist_search_slots" {
        let familiar = request["familiar"].as_u64()?;
        let similar = request["similar"].as_u64()?;
        let difference = request["artistScore"].as_f64().unwrap_or_default()
            - request["similarScore"].as_f64().unwrap_or_default();
        return serde_json::to_vec(&artist_search_slots(familiar, similar, difference)).ok();
    }
    let result = SCHEDULERS.with(|schedulers| {
        let mut schedulers = schedulers.borrow_mut();
        if op == "open" {
            let concurrency = request["concurrency"].as_f64()?;
            let capacity = request["capacity"].as_f64()?;
            return Some(json!(
                schedulers.insert(Scheduler::new(concurrency, capacity))?
            ));
        }
        if op == "close" {
            return schedulers.remove(&request).map(|()| Value::Null);
        }
        let scheduler = schedulers.get_mut(&request)?;
        if op == "request" {
            return scheduler.request(request["key"].as_str()?);
        }
        let id = u32::try_from(request["id"].as_u64()?).ok()?;
        match op {
            "release" => Some(json!(scheduler.drop_owner(id))),
            "finish" => Some(json!(scheduler.finish(id))),
            _ => None,
        }
    })?;
    serde_json::to_vec(&result).ok()
}

fn artist_search_slots(
    familiar: u64,
    similar: u64,
    difference: f64,
) -> ([u64; 2], Option<(f64, [u64; 2])>) {
    const EXPLORATION_SHARE: f64 = 0.15;
    let familiar_slots = familiar.min(8);
    let similar_slots = similar.min(3);
    if difference.abs() < 0.12 || familiar_slots < 4 || similar_slots < 3 {
        return ([familiar_slots, similar_slots], None);
    }
    let favor_familiar = if familiar > familiar_slots {
        [familiar_slots + 1, similar_slots - 1]
    } else {
        [familiar_slots, similar_slots]
    };
    let favor_similar = if similar > similar_slots {
        [familiar_slots - 1, similar_slots + 1]
    } else {
        [familiar_slots, similar_slots]
    };
    if difference > 0.0 {
        (favor_familiar, Some((EXPLORATION_SHARE, favor_similar)))
    } else {
        (favor_similar, Some((EXPLORATION_SHARE, favor_familiar)))
    }
}

#[no_mangle]
pub extern "C" fn wave_scheduler(length: usize) -> i32 {
    dispatch_packet(length, command)
}
