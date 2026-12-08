use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Deserialize)]
struct Entry {
    id: String,
    entry: Option<String>,
}

fn same_collection(a: &[Entry], b: &[Entry]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut counts = HashMap::new();
    for entry in a {
        *counts.entry(&entry.id).or_insert(0usize) += 1;
    }
    for entry in b {
        match counts.get_mut(&entry.id) {
            Some(count) if *count > 0 => *count -= 1,
            _ => return false,
        }
    }
    true
}

fn repair_entries(queue: &mut [Entry], previous: &[Entry], nonce: &str) -> Vec<(usize, String)> {
    let mut reserved: HashSet<_> = queue.iter().filter_map(|row| row.entry.clone()).collect();
    if reserved.len() == queue.len() {
        return Vec::new();
    }
    let mut prior = HashMap::<_, VecDeque<_>>::new();
    for row in previous {
        if let Some(key) = &row.entry {
            if !reserved.contains(key) {
                prior.entry(row.id.as_str()).or_default().push_back(key);
            }
        }
    }
    let mut used = HashSet::new();
    let mut serial = 0;
    let mut changes = Vec::new();
    for (index, row) in queue.iter_mut().enumerate() {
        if row
            .entry
            .as_ref()
            .is_some_and(|key| used.insert(key.clone()))
        {
            continue;
        }
        let reused = if row.entry.is_none() {
            prior.get_mut(row.id.as_str()).and_then(|keys| {
                std::iter::from_fn(|| keys.pop_front())
                    .find(|key| !used.contains(*key))
                    .cloned()
            })
        } else {
            None
        };
        let key = reused.unwrap_or_else(|| loop {
            let key = format!("{nonce}:{serial}");
            serial += 1;
            if reserved.insert(key.clone()) && !used.contains(&key) {
                break key;
            }
        });
        used.insert(key.clone());
        row.entry = Some(key.clone());
        changes.push((index, key));
    }
    changes
}

fn selected_index(queue: &[Entry], track: &Entry, restore: Option<usize>) -> Option<usize> {
    track
        .entry
        .as_ref()
        .and_then(|key| {
            queue
                .iter()
                .position(|row| row.entry.as_ref() == Some(key) && row.id == track.id)
        })
        .or_else(|| restore.filter(|&index| queue.get(index).is_some_and(|row| row.id == track.id)))
        .or_else(|| queue.iter().position(|row| row.id == track.id))
}

fn session_window(queue: &[Entry], track: &Entry, cursor: Option<i32>) -> Value {
    const LIMIT: usize = 500;
    let matching_recording = |entry: &Entry| entry.id == track.id;
    let mut occurrence = None;
    if let Some(key) = &track.entry {
        let mut matches = queue
            .iter()
            .enumerate()
            .filter(|(_, row)| matching_recording(row) && row.entry.as_ref() == Some(key));
        if let Some((index, _)) = matches.next() {
            if matches.next().is_none() {
                occurrence = Some(index);
            }
        }
    }
    let mut selected = occurrence
        .or_else(|| {
            let index = usize::try_from(cursor?).ok()?;
            queue.get(index).filter(|row| matching_recording(row))?;
            Some(index)
        })
        .or_else(|| queue.iter().position(matching_recording));
    if let Some(key) = &track.entry {
        if !queue.iter().any(|row| row.entry.as_ref() == Some(key)) {
            selected = None;
        }
    }
    // The cursor can precede the next item when the audible row was removed.
    let inserted = if selected.is_none() {
        cursor
            .filter(|&index| index >= -1 && i64::from(index) < queue.len() as i64)
            .map(|index| (index + 1) as usize)
    } else {
        None
    };
    selected = selected.or(inserted);
    let start = selected.unwrap_or(0).saturating_sub(LIMIT / 2);
    let end = (queue.len() + usize::from(inserted.is_some())).min(start + LIMIT);
    json!({ "start": start, "end": end, "selected": selected, "inserted": inserted, "limit": LIMIT })
}

fn shuffle_tail(length: usize, current: i32, random: &[f64]) -> Value {
    let split = (i64::from(current) + 1).clamp(0, length as i64) as usize;
    let count = (length - split).saturating_sub(1);
    if count == 0 {
        return json!({ "indices": [] });
    }
    if random.len() < count {
        return json!({ "randomNeeded": count });
    }
    let mut indices: Vec<_> = (split..length).collect();
    for (i, &sample) in (1..=count).rev().zip(random) {
        let j = ((sample * (i + 1) as f64) as usize).min(i);
        indices.swap(i, j);
    }
    json!({ "indices": indices })
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Edit {
    Insert { at: Option<i64> },
    PlayNext,
    Remove { at: Option<i64> },
    Move { from: Option<i64>, to: Option<i64> },
}

fn edit_queue(length: i64, cursor: i64, edit: Edit) -> Option<Value> {
    let existing = |index: i64| (0..length).contains(&index);
    let (index, next) = match edit {
        Edit::Insert { at } => {
            let index = at
                .filter(|&index| (0..=length).contains(&index))
                .unwrap_or(length);
            (index, cursor + i64::from(index <= cursor))
        }
        Edit::PlayNext => {
            let at = cursor.saturating_add(1);
            let at = if at < 0 {
                length.saturating_add(at)
            } else {
                at
            };
            (at.clamp(0, length), cursor)
        }
        Edit::Remove { at } => {
            let index = at.filter(|&index| existing(index))?;
            (index, cursor - i64::from(index <= cursor))
        }
        Edit::Move { from, to } => {
            let from = from.filter(|&index| existing(index))?;
            let to = to.filter(|&index| existing(index) && index != from)?;
            let next = if cursor == from {
                to
            } else {
                cursor - i64::from(from < cursor && to >= cursor)
                    + i64::from(from > cursor && to <= cursor)
            };
            (to, next)
        }
    };
    Some(json!({ "index": index, "cursor": next }))
}

// A Fenwick tree tracks the remaining rows. A random rank selects the same
// row as removing that rank from a list, without shifting the rest of the list.
fn append_shuffled(planned: &mut VecDeque<String>, pool: &[&str], random: &[f64]) {
    let length = pool.len();
    if length == 0 {
        return;
    }
    let low_bit = |index: usize| index & index.wrapping_neg();
    let mut counts: Vec<_> = (0..=length).map(low_bit).collect();
    let top = 1 << (usize::BITS - 1 - length.leading_zeros());
    for (remaining, &sample) in (1..=length).rev().zip(random) {
        let mut rank = ((sample * remaining as f64) as usize).min(remaining - 1);
        let mut index = 0;
        let mut step = top;
        while step > 0 {
            let next = index + step;
            if next <= length && counts[next] <= rank {
                rank -= counts[next];
                index = next;
            }
            step >>= 1;
        }
        planned.push_back(pool[index].to_owned());
        index += 1;
        while index <= length {
            counts[index] -= 1;
            index += low_bit(index);
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
struct Shuffle {
    visited: HashSet<String>,
    back: VecDeque<String>,
    forward: Vec<String>,
    current: Option<String>,
    planned: VecDeque<String>,
    next_pass: bool,
    forced: HashSet<String>,
}

struct Indices<'a> {
    order: Vec<&'a str>,
    index: HashMap<&'a str, usize>,
}

impl<'a> Indices<'a> {
    fn new(keys: &'a [String]) -> Self {
        let mut order = Vec::with_capacity(keys.len());
        let mut index = HashMap::with_capacity(keys.len());
        for (i, key) in keys.iter().enumerate() {
            if let std::collections::hash_map::Entry::Vacant(slot) = index.entry(key.as_str()) {
                order.push(key.as_str());
                slot.insert(i);
            }
        }
        Self { order, index }
    }

    fn contains(&self, key: &str) -> bool {
        self.index.contains_key(key)
    }
}

impl Shuffle {
    fn sync(&mut self, keys: &Indices<'_>) {
        self.visited.retain(|key| keys.contains(key));
        self.back.retain(|key| keys.contains(key));
        self.forward.retain(|key| keys.contains(key));
        self.planned.retain(|key| keys.contains(key));
        self.forced.retain(|key| keys.contains(key));
        if self
            .current
            .as_deref()
            .is_some_and(|key| !keys.contains(key))
        {
            self.current = None;
        }
    }

    fn remember_current(&mut self) {
        if let Some(key) = self.current.take() {
            self.back.push_back(key);
            if self.back.len() > 1000 {
                self.back.pop_front();
            }
        }
    }

    fn visit(&mut self, keys: &Indices<'_>, current: Option<&str>) {
        self.sync(keys);
        let Some(key) = current.filter(|key| keys.contains(key)) else {
            return;
        };
        if self.current.as_deref() != Some(key) {
            self.remember_current();
            self.forward.clear();
            self.current = Some(key.to_owned());
        }
        self.visited.insert(key.to_owned());
        if !self.next_pass {
            self.planned.retain(|candidate| candidate != key);
        }
        self.forced.remove(key);
    }

    fn has_next(&self, keys: &Indices<'_>, repeat: bool) -> bool {
        !self.forward.is_empty()
            || (!self.next_pass
                && self
                    .planned
                    .iter()
                    .any(|key| !self.visited.contains(key) || self.forced.contains(key)))
            || keys.order.iter().any(|key| !self.visited.contains(*key))
            || (repeat && !keys.order.is_empty())
    }

    fn plan(&mut self, keys: &Indices<'_>, repeat: bool, random: &[f64]) -> Result<(), usize> {
        let unvisited: Vec<_> = keys
            .order
            .iter()
            .copied()
            .filter(|key| !self.visited.contains(*key))
            .collect();
        if self.next_pass && (!unvisited.is_empty() || !repeat) {
            self.planned.clear();
            self.next_pass = false;
        }
        if !self.next_pass {
            self.planned
                .retain(|key| !self.visited.contains(key) || self.forced.contains(key));
        }
        let reserved: HashSet<_> = self
            .forward
            .iter()
            .chain(&self.planned)
            .map(String::as_str)
            .collect();
        let mut pool: Vec<_> = unvisited
            .into_iter()
            .filter(|key| !reserved.contains(key))
            .collect();
        if pool.is_empty()
            && self.planned.is_empty()
            && self.forward.is_empty()
            && repeat
            && !keys.order.is_empty()
        {
            self.next_pass = true;
            pool.extend(
                keys.order
                    .iter()
                    .copied()
                    .filter(|key| keys.order.len() == 1 || Some(*key) != self.current.as_deref()),
            );
        }
        if pool.len() > random.len() {
            return Err(pool.len());
        }
        append_shuffled(&mut self.planned, &pool, random);
        // The last song of a complete pass can recur later in the next pass.
        if self.next_pass && keys.order.len() > 1 {
            if let Some(current) = &self.current {
                if !self.planned.contains(current) {
                    self.planned.push_back(current.clone());
                }
            }
        }
        Ok(())
    }

    fn next(&mut self) -> Option<String> {
        let key = self.forward.pop().or_else(|| {
            if self.next_pass {
                self.visited.clear();
                self.next_pass = false;
            }
            self.planned.pop_front()
        })?;
        if self.current.as_ref() != Some(&key) {
            self.remember_current();
        }
        self.current = Some(key.clone());
        self.visited.insert(key.clone());
        self.forced.remove(&key);
        self.planned.retain(|candidate| candidate != &key);
        Some(key)
    }

    fn previous(&mut self) -> Option<String> {
        let key = self.back.pop_back()?;
        if let Some(current) = self.current.replace(key.clone()) {
            self.forward.push(current);
        }
        Some(key)
    }

    fn upcoming(&self) -> impl Iterator<Item = &String> {
        let forward: HashSet<_> = self.forward.iter().collect();
        self.forward.iter().rev().chain(
            self.planned
                .iter()
                .filter(move |key| !forward.contains(key)),
        )
    }

    fn move_upcoming(&mut self, from: &str, to: &str) {
        let mut order: VecDeque<_> = self.upcoming().cloned().collect();
        let from = order.iter().position(|key| key == from);
        let to = order.iter().position(|key| key == to);
        if let (Some(from), Some(to)) = (from, to) {
            if from != to {
                let key = order.remove(from).unwrap();
                order.insert(to, key);
                self.forced = order
                    .iter()
                    .filter(|key| self.visited.contains(*key))
                    .cloned()
                    .collect();
                self.forward.clear();
                self.planned = order;
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ShuffleAction {
    Visit,
    HasNext,
    Upcoming,
    Prioritize,
    Move,
    Reshuffle,
    Next,
    Previous,
}

#[derive(Deserialize)]
struct ShuffleRequest {
    state: Option<Shuffle>,
    action: ShuffleAction,
    #[serde(default)]
    keys: Vec<String>,
    current: Option<String>,
    #[serde(default)]
    repeat: bool,
    #[serde(default)]
    random: Vec<f64>,
    from: Option<String>,
    to: Option<String>,
}

#[derive(Serialize)]
struct ShuffleReply {
    state: Shuffle,
    result: Value,
}

fn shuffle(request: ShuffleRequest) -> Option<Vec<u8>> {
    use ShuffleAction::*;
    let mut state = request.state.unwrap_or_default();
    match request.action {
        Prioritize => {
            let key = request.from?;
            state.forward.retain(|candidate| candidate != &key);
            state.planned.retain(|candidate| candidate != &key);
            state.forward.push(key);
            return serde_json::to_vec(&ShuffleReply {
                state,
                result: Value::Null,
            })
            .ok();
        }
        Reshuffle => {
            state.planned.clear();
            state.next_pass = false;
            state.forced.clear();
            return serde_json::to_vec(&ShuffleReply {
                state,
                result: Value::Null,
            })
            .ok();
        }
        _ => {}
    }
    let keys = Indices::new(&request.keys);
    state.visit(&keys, request.current.as_deref());
    if matches!(request.action, Upcoming | Next | Move) {
        if let Err(count) = state.plan(&keys, request.repeat, &request.random) {
            return serde_json::to_vec(&json!({ "randomNeeded": count })).ok();
        }
    }
    let result = match request.action {
        Visit => Value::Null,
        HasNext => json!(state.has_next(&keys, request.repeat)),
        Upcoming => json!(state
            .upcoming()
            .map(|key| keys.index[key.as_str()])
            .collect::<Vec<_>>()),
        Next => json!(state
            .next()
            .and_then(|key| keys.index.get(key.as_str()).copied())),
        Previous => json!(state
            .previous()
            .and_then(|key| keys.index.get(key.as_str()).copied())),
        Move => {
            state.move_upcoming(&request.from?, &request.to?);
            Value::Null
        }
        Prioritize | Reshuffle => unreachable!(),
    };
    serde_json::to_vec(&ShuffleReply { state, result }).ok()
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Ensure {
        queue: Vec<Entry>,
        previous: Vec<Entry>,
        nonce: String,
    },
    Select {
        queue: Vec<Entry>,
        replacement: Option<Vec<Entry>>,
        track: Entry,
        restore: Option<usize>,
        nonce: String,
    },
    SameCollection {
        a: Vec<Entry>,
        b: Vec<Entry>,
    },
    SessionWindow {
        queue: Vec<Entry>,
        track: Entry,
        cursor: Option<i32>,
    },
    ShuffleTail {
        length: usize,
        current: i32,
        #[serde(default)]
        random: Vec<f64>,
    },
    Edit {
        length: usize,
        cursor: i64,
        #[serde(flatten)]
        edit: Edit,
    },
    Shuffle(ShuffleRequest),
}

pub fn run(bytes: &[u8]) -> Option<Vec<u8>> {
    let result = match serde_json::from_slice(bytes).ok()? {
        Request::Ensure {
            mut queue,
            previous,
            nonce,
        } => json!(repair_entries(&mut queue, &previous, &nonce)),
        Request::Select {
            queue,
            replacement,
            track,
            restore,
            nonce,
        } => {
            let reset_shuffle = replacement
                .as_ref()
                .is_some_and(|next| !same_collection(&queue, next));
            let (mut entries, previous) = match replacement {
                Some(next) => (next, queue),
                None => (queue, Vec::new()),
            };
            let changes = repair_entries(&mut entries, &previous, &nonce);
            let index = selected_index(&entries, &track, restore);
            json!({ "changes": changes, "index": index, "resetShuffle": reset_shuffle })
        }
        Request::SameCollection { a, b } => json!(same_collection(&a, &b)),
        Request::SessionWindow {
            queue,
            track,
            cursor,
        } => session_window(&queue, &track, cursor),
        Request::ShuffleTail {
            length,
            current,
            random,
        } => shuffle_tail(length, current, &random),
        Request::Edit {
            length,
            cursor,
            edit,
        } => edit_queue(i64::try_from(length).ok()?, cursor, edit).unwrap_or(Value::Null),
        Request::Shuffle(request) => return shuffle(request),
    };
    serde_json::to_vec(&result).ok()
}

// Host callbacks decide whether a track is playable. The core owns traversal and the two-item limit.
pub fn prefetch(
    length: f64,
    current: f64,
    offset: f64,
    wrap: bool,
    shuffled: bool,
    candidate: f64,
    accepted: f64,
    count: u32,
) -> f64 {
    const END: f64 = -2.0;
    const SKIP: f64 = -1.0;
    if count >= 2 {
        return END;
    }
    let index = if shuffled {
        if candidate.fract() != 0.0 || candidate < 0.0 || candidate >= length {
            return SKIP;
        }
        candidate
    } else {
        if offset > length {
            return END;
        }
        let mut index = current + offset;
        if wrap && length > 0.0 {
            index %= length;
        }
        if index < 0.0 || index >= length {
            return END;
        }
        index
    };
    if index == current || (shuffled && index == accepted) {
        SKIP
    } else {
        index
    }
}
