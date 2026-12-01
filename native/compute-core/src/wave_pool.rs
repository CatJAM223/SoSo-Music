use crate::{dispatch_packet, read_decision, same_song, Song, Token};
use std::collections::HashMap;

struct Row {
    id: u32,
    recording: u32,
    existing_group: u32,
    recording_group: u32,
    provider: u32,
    exact_offer: u32,
    score: f64,
}

/// The encoded position is one-based, with zero meaning no match.
fn last_offer(
    song: &Song,
    offered: &[Song],
    tokens: &[Token],
    exact: usize,
    membership: bool,
) -> usize {
    if membership && exact != 0 {
        return exact;
    }
    offered[exact..]
        .iter()
        .rposition(|previous| same_song(previous, song, tokens))
        .map_or(exact, |i| i + exact + 1)
}

fn offers(bytes: &[u8]) -> Option<Vec<u8>> {
    let (mut job, mut tail) = read_decision(bytes)?;
    let exact = tail.word()? as usize;
    if job.candidates.len() != 1
        || !job.recent.is_empty()
        || exact > job.offered.len()
        || !tail.finished()
        || !job.prepare()
    {
        return None;
    }
    let position = last_offer(&job.candidates[0], &job.offered, &job.tokens, exact, false);
    Some((position as u32).to_le_bytes().to_vec())
}

fn run(bytes: &[u8]) -> Option<Vec<u8>> {
    let (mut job, mut tail) = read_decision(bytes)?;
    let previous = tail.word()? as usize;
    let limit = tail.word()? as usize;
    let flags = tail.word()?;
    if previous > job.candidates.len() || flags > 3 {
        return None;
    }
    let mut rows = Vec::new();
    for _ in previous..job.candidates.len() {
        let row = Row {
            id: tail.word()?,
            recording: tail.word()?,
            existing_group: tail.word()?,
            recording_group: tail.word()?,
            provider: tail.word()?,
            exact_offer: tail.word()?,
            score: tail.float()?,
        };
        if row.existing_group as usize > previous
            || row.recording_group as usize > previous
            || row.exact_offer as usize > job.offered.len()
            || !row.score.is_finite()
        {
            return None;
        }
        rows.push(row);
    }
    if !tail.finished() || !job.prepare() {
        return None;
    }
    let group_songs = &job.candidates[..previous];
    let incoming = &job.candidates[previous..];
    let oldest_first = flags & 1 != 0;
    let balance_providers = flags & 2 != 0;
    let mut provider_ranks = HashMap::new();
    let mut ranked = Vec::new();
    for (index, (song, row)) in incoming.iter().zip(&rows).enumerate() {
        if job
            .recent
            .iter()
            .any(|heard| same_song(heard, song, &job.tokens))
        {
            continue;
        }
        let position = last_offer(
            song,
            &job.offered,
            &job.tokens,
            row.exact_offer as usize,
            !oldest_first,
        );
        let exposure = if oldest_first {
            position
        } else {
            usize::from(position != 0)
        };
        let rank = if balance_providers {
            let score = if row.score == 0.0 {
                0
            } else {
                row.score.to_bits()
            };
            let next = provider_ranks
                .entry((score, exposure, row.provider))
                .or_insert(0);
            let rank = *next;
            *next += 1;
            rank
        } else {
            0
        };
        ranked.push((index, exposure, rank));
    }
    ranked.sort_by(|&(a, ae, ar), &(b, be, br)| {
        rows[b]
            .score
            .partial_cmp(&rows[a].score)
            .unwrap()
            .then(ae.cmp(&be))
            .then(ar.cmp(&br))
    });
    let mut output = (ranked.len() as u32).to_le_bytes().to_vec();
    let mut added_tracks = HashMap::new();
    let mut recordings = HashMap::new();
    let mut new_groups = Vec::new();
    let mut accepted = Vec::new();
    for (index, _, _) in ranked {
        let song = &incoming[index];
        let row = &rows[index];
        let within_quota = limit >= incoming.len()
            || accepted
                .iter()
                .any(|&i: &usize| same_song(&incoming[i], song, &job.tokens));
        if !within_quota && accepted.len() >= limit {
            continue;
        }
        let existing = added_tracks
            .get(&row.id)
            .copied()
            .or_else(|| row.existing_group.checked_sub(1));
        let group = existing.unwrap_or_else(|| {
            recordings
                .get(&row.recording)
                .copied()
                .or_else(|| row.recording_group.checked_sub(1))
                .or_else(|| {
                    group_songs
                        .iter()
                        .chain(new_groups.iter().map(|&i| &incoming[i]))
                        .position(|previous| same_song(previous, song, &job.tokens))
                        .map(|i| i as u32)
                })
                .unwrap_or_else(|| {
                    let group = (previous + new_groups.len()) as u32;
                    new_groups.push(index);
                    group
                })
        });
        if existing.is_none() {
            added_tracks.insert(row.id, group);
            if row.recording != 0 {
                recordings.insert(row.recording, group);
            }
            if !within_quota {
                accepted.push(index);
            }
        }
        output.extend_from_slice(&(index as u32).to_le_bytes());
        output.extend_from_slice(&group.to_le_bytes());
        output.extend_from_slice(&u32::from(existing.is_none()).to_le_bytes());
    }
    Some(output)
}

#[no_mangle]
pub extern "C" fn wave_pool(length: usize) -> i32 {
    dispatch_packet(length, run)
}

#[no_mangle]
pub extern "C" fn wave_offers(length: usize) -> i32 {
    dispatch_packet(length, offers)
}
