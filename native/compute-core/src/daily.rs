use crate::{dispatch_packet, read_decision, same_song, Cursor};
use std::collections::{HashMap, HashSet};

#[derive(PartialEq)]
struct Key {
    provider_id: u32,
    recording: u32,
}
impl Key {
    fn read(input: &mut Cursor<'_>) -> Option<Self> {
        Some(Self {
            provider_id: input.word()?,
            recording: input.word()?,
        })
    }

    fn matches(&self, other: &Self) -> bool {
        self.provider_id == other.provider_id || self.recording == other.recording
    }
}

/// Test one page of library entries or dislikes against the remaining candidates.
fn blocked(bytes: &[u8]) -> Option<Vec<u8>> {
    let (mut job, mut tail) = read_decision(bytes)?;
    if !job.offered.is_empty() || !job.prepare() {
        return None;
    }
    let mut keys = (0..job.candidates.len() + job.recent.len())
        .map(|_| Key::read(&mut tail))
        .collect::<Option<Vec<_>>>()?;
    if !tail.finished() {
        return None;
    }
    let entries = keys.split_off(job.candidates.len());
    let ids: HashSet<_> = entries.iter().map(|key| key.provider_id).collect();
    let recordings: HashSet<_> = entries.iter().map(|key| key.recording).collect();
    Some(
        job.candidates
            .iter()
            .zip(keys)
            .map(|(song, key)| {
                u8::from(
                    ids.contains(&key.provider_id)
                        || recordings.contains(&key.recording)
                        || job
                            .recent
                            .iter()
                            .any(|prior| same_song(prior, song, &job.tokens)),
                )
            })
            .collect(),
    )
}

/// Carry each artist's first distinct rejection across pages until a second is found.
fn artist_update(bytes: &[u8]) -> Option<Vec<u8>> {
    let (mut job, mut tail) = read_decision(bytes)?;
    if !job.offered.is_empty() || !job.prepare() {
        return None;
    }
    let n = job.candidates.len();
    let keys = (0..n + job.recent.len())
        .map(|_| Key::read(&mut tail))
        .collect::<Option<Vec<_>>>()?;
    let count = tail.word()? as usize;
    if count > 8192 || count * 8 != tail.bytes.len().checked_sub(tail.offset)? {
        return None;
    }
    let mut requested = Vec::with_capacity(count);
    let mut states = HashMap::new();
    for _ in 0..count {
        let artist = tail.word()?;
        let prior = tail.word()?;
        let first = (prior != u32::MAX).then_some(prior as usize);
        if first.is_some_and(|i| i < n || i >= keys.len()) {
            return None;
        }
        requested.push(artist);
        states.insert(artist, (first, false));
    }
    for (i, song) in job.candidates.iter().enumerate() {
        for artist in &song.artists {
            if let Some((first, saturated)) = states.get_mut(artist) {
                if *saturated {
                    continue;
                }
                match *first {
                    Some(j) => {
                        let other = if j < n {
                            &job.candidates[j]
                        } else {
                            &job.recent[j - n]
                        };
                        *saturated =
                            !keys[i].matches(&keys[j]) && !same_song(other, song, &job.tokens);
                    }
                    None => *first = Some(i),
                }
            }
        }
    }
    let mut out = Vec::with_capacity(count * 8);
    for artist in requested {
        let (first, saturated) = states[&artist];
        out.extend_from_slice(&first.map_or(u32::MAX, |i| i as u32).to_le_bytes());
        out.extend_from_slice(&(u32::from(first.is_some()) + u32::from(saturated)).to_le_bytes());
    }
    Some(out)
}

fn select(bytes: &[u8]) -> Option<Vec<u8>> {
    let (mut job, mut tail) = read_decision(bytes)?;
    if !job.recent.is_empty() || !job.offered.is_empty() || !job.prepare() {
        return None;
    }
    let n = job.candidates.len();
    let count = tail.word()? as usize;
    if count > 65536 {
        return None;
    }
    let mut weights = HashMap::new();
    for _ in 0..count {
        let artist = tail.word()?;
        let weight = tail.word()?;
        if !(1..=2).contains(&weight) {
            return None;
        }
        weights.insert(artist, weight);
    }
    let mut keys = Vec::with_capacity(n);
    let mut ranked = Vec::new();
    for (index, song) in job.candidates.iter().enumerate() {
        keys.push(Key::read(&mut tail)?);
        let flags = tail.word()?;
        if flags > 3 {
            return None;
        }
        if flags & 2 != 0 || song.artists.is_empty() {
            continue;
        }
        let retained = flags & 1 != 0;
        let weight = if retained {
            0
        } else {
            song.artists
                .iter()
                .filter_map(|artist| weights.get(artist))
                .copied()
                .max()
                .unwrap_or(0)
        };
        ranked.push((!retained, weight, index));
    }
    if !tail.finished() {
        return None;
    }
    ranked.sort_unstable();
    let mut selected = Vec::new();
    for limit in [1, 2] {
        for &(new, _, i) in &ranked {
            if selected.len() == 5 {
                break;
            }
            let song = &job.candidates[i];
            if selected.contains(&i)
                || selected.iter().any(|&j: &usize| {
                    keys[j].matches(&keys[i]) || same_song(&job.candidates[j], song, &job.tokens)
                })
                || (new
                    && song.artists.iter().any(|artist| {
                        selected
                            .iter()
                            .filter(|&&j| job.candidates[j].artists.contains(artist))
                            .count()
                            >= limit
                    }))
            {
                continue;
            }
            selected.push(i);
        }
    }
    Some(
        selected
            .iter()
            .flat_map(|&index| (index as u32).to_le_bytes())
            .collect(),
    )
}

#[no_mangle]
pub extern "C" fn daily_blocked(length: usize) -> i32 {
    dispatch_packet(length, blocked)
}
#[no_mangle]
pub extern "C" fn daily_artist_update(length: usize) -> i32 {
    dispatch_packet(length, artist_update)
}
#[no_mangle]
pub extern "C" fn daily_select(length: usize) -> i32 {
    dispatch_packet(length, select)
}
