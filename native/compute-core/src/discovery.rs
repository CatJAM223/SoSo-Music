use crate::{dispatch_packet, read_decision, same_song};
use std::collections::HashSet;

fn select(bytes: &[u8]) -> Option<Vec<u8>> {
    let (mut job, mut tail) = read_decision(bytes)?;
    let count = job.candidates.len();
    let limit = tail.word()? as usize;
    if limit > count || !job.recent.is_empty() || !job.offered.is_empty() || !job.prepare() {
        return None;
    }
    let keys = tail.indices(count)?;
    if !tail.finished() {
        return None;
    }

    let mut accepted: Vec<usize> = Vec::with_capacity(limit);
    let mut seen = HashSet::with_capacity(limit);
    for (index, candidate) in job.candidates.iter().enumerate() {
        if accepted.len() >= limit {
            break;
        }
        let key = keys[index];
        if seen.contains(&key)
            || accepted
                .iter()
                .any(|&prior| same_song(&job.candidates[prior], candidate, &job.tokens))
        {
            continue;
        }
        seen.insert(key);
        accepted.push(index);
    }
    Some(
        accepted
            .into_iter()
            .flat_map(|i| (i as u32).to_le_bytes())
            .collect(),
    )
}

#[no_mangle]
pub extern "C" fn select_discovery(length: usize) -> i32 {
    dispatch_packet(length, select)
}
