//! Numeric Wave queue selection. Text normalization and stable object identities stay in JS.

pub(super) struct Profile {
    pub(super) energy: f64,
    pub(super) styles: Vec<usize>,
}
pub(super) struct Candidate {
    pub(super) matrix_index: usize,
    pub(super) opening_age: Option<usize>,
    pub(super) variation: f64,
    pub(super) mode_group: usize,
    pub(super) artists: Vec<usize>,
    pub(super) profile: Profile,
    pub(super) known: bool,
    pub(super) familiarity: usize,
    pub(super) liked: bool,
    pub(super) source: usize,
    pub(super) music: f64,
    pub(super) like: f64,
    pub(super) exposure: f64,
    pub(super) version: f64,
    pub(super) radio: f64,
    pub(super) feedback: f64,
    pub(super) album: bool,
    pub(super) duration: bool,
    pub(super) non_song: bool,
}
pub(super) struct Job {
    pub(super) candidates: Vec<Candidate>,
    pub(super) pairs: Vec<u8>,
    pub(super) matrix_count: usize,
    pub(super) limit: usize,
    pub(super) mood: usize,
    pub(super) previous_liked: bool,
    pub(super) novelty: f64,
    pub(super) familiarity_targets: Option<[f64; 3]>,
    pub(super) phase: f64,
    pub(super) offset: f64,
    pub(super) counts: Vec<f64>,
    pub(super) recent: Vec<Vec<usize>>,
    pub(super) previous: Option<Profile>,
}
pub(super) fn familiarity_targets(mood: usize, setting: usize, adjustment: f64) -> [f64; 3] {
    let (heard, new_artist): (f64, f64) = match mood {
        3 => (0.10, 0.66),
        4 => (0.30, 0.38),
        _ => (0.40, 0.23),
    };
    let shift = [0.18, 0.0, -0.18][setting];
    let learning = if adjustment.is_finite() {
        adjustment.clamp(-0.04, 0.04)
    } else {
        0.0
    };
    let heard = (heard + shift - learning).clamp(0.03, if mood == 3 { 0.23 } else { 0.65 });
    let new_artist =
        (new_artist - shift + learning).clamp(if mood == 3 { 0.50 } else { 0.05 }, 0.86);
    [heard, 1.0 - heard - new_artist, new_artist]
}
fn overlap(left: &[usize], right: &[usize]) -> bool {
    left.iter().any(|artist| right.contains(artist))
}
pub(super) fn transition(a: &Profile, b: Option<&Profile>, mood: usize) -> f64 {
    let Some(b) = b else { return 0.0 };
    let opposition = (-a.energy * b.energy).clamp(0.0, 1.0);
    let similarity = if a.styles.is_empty() || b.styles.is_empty() {
        0.0
    } else {
        let shared = a.styles.iter().filter(|id| b.styles.contains(id)).count();
        shared as f64 / ((a.styles.len() * b.styles.len()) as f64).sqrt() * (1.0 - 0.8 * opposition)
    };
    if mood == 4 {
        -similarity * 3.0
    } else {
        similarity * 1.5 - opposition
    }
}
// Slots count library recordings, new artists in familiar styles and neighbouring styles.
fn station_slot(mood: usize, position: usize, used: &mut [usize; 3]) -> usize {
    let weights = match mood {
        3 => [20, 0, 80],
        4 => [35, 25, 40],
        _ => [50, 50, 0],
    };
    let slot = (0..3)
        .filter(|&i| weights[i] > 0)
        .max_by_key(|&i| weights[i] * (position as i64 + 1) - 100 * used[i] as i64)
        .unwrap();
    used[slot] += 1;
    slot
}

// Group 0 is an unclassified legacy queue. Unknown tags are a fallback, not genre evidence.
fn station_penalty(slot: usize, group: usize) -> f64 {
    const PENALTY: [[f64; 7]; 3] = [
        [0., 0., 22., 28., 30., 27., 45.],
        [0., 40., 0., 31., 20., 32., 48.],
        [0., 40., 29., 0., 20., 35., 48.],
    ];
    PENALTY[slot][group]
}

pub(super) fn calculate(mut job: Job) -> Vec<u8> {
    const DISTANCE: [f64; 8] = [48.0, 40.0, 32.0, 24.0, 18.0, 12.0, 8.0, 4.0];
    let mut remaining: Vec<usize> = (0..job.candidates.len()).collect();
    let mut selected: Vec<usize> = Vec::with_capacity(job.limit);
    let mut previous_source = 0;
    let mut previous_music = job.previous.as_ref();
    let mut familiarity_counts = [0.0; 3];
    let station = job.candidates.iter().any(|entry| entry.mode_group != 0);
    let mut used = [0; 3];
    while !remaining.is_empty() && selected.len() < job.limit {
        let position = job.offset + selected.len() as f64;
        let slot = station.then(|| station_slot(job.mood, selected.len(), &mut used));
        let mood_confidence = |i: usize| {
            let directed = if job.mood == 1 {
                job.candidates[i].profile.energy
            } else {
                -job.candidates[i].profile.energy
            };
            if directed >= 1.0 {
                2
            } else if directed > 0.0 {
                1
            } else {
                0
            }
        };
        let opening_confidence = if (station || position < 5.0) && matches!(job.mood, 1 | 2) {
            remaining
                .iter()
                .map(|&i| mood_confidence(i))
                .max()
                .unwrap_or(0)
        } else {
            0
        };
        let eligible = |i| opening_confidence == 0 || mood_confidence(i) == opening_confidence;
        let space_likes = job.mood != 5
            && job.previous_liked
            && remaining
                .iter()
                .any(|&i| eligible(i) && !job.candidates[i].liked);
        // Never repeat the last opener when another equally eligible track is available.
        let playable = |i: usize| eligible(i) && !(space_likes && job.candidates[i].liked);
        let change_lead = position == 0.0
            && remaining
                .iter()
                .any(|&i| playable(i) && job.candidates[i].opening_age != Some(0));
        let wants_familiar = ((position + 1.0) * job.novelty + job.phase + 1e-9).floor()
            == (position * job.novelty + job.phase + 1e-9).floor();
        let mut best_index = 0;
        let mut best_score = f64::NEG_INFINITY;
        for (index, &id) in remaining.iter().enumerate() {
            let c = &job.candidates[id];
            if !playable(id) || (change_lead && c.opening_age == Some(0)) {
                continue;
            }
            let mut score = if let Some(slot) = slot {
                -station_penalty(slot, c.mode_group)
            } else if let Some(targets) = job.familiarity_targets {
                let deficit = (selected.len() as f64 + 1.0) * targets[c.familiarity]
                    - familiarity_counts[c.familiarity];
                deficit.clamp(-2.0, 2.0) * if job.mood == 3 { 7.0 } else { 4.0 }
            } else if c.known == wants_familiar {
                if job.mood == 3 {
                    12.0
                } else if job.mood == 4 {
                    8.0
                } else {
                    4.0
                }
            } else {
                0.0
            };
            score += if c.known { 0.5 } else { 0.0 };
            score -= c.exposure;
            if position < 5.0 {
                // Prefer a different opening, falling back to the least recent entries.
                // Keep spacing, mood and quality relevant even in a small catalogue.
                if let Some(age) = c.opening_age {
                    score -= 12.0 + 12.0 / (1.0 + (age / 5) as f64);
                }
                score += c.variation * 1.5;
            }
            score += c.like + c.music + transition(&c.profile, previous_music, job.mood);
            // radio == -1 represents an absent/non-finite provider value.
            if c.radio >= 0.0 {
                score += c.radio * 1.5;
            }
            score += c.feedback;
            let mut distance = 0.0;
            let mut density = 0;
            for (back, artists) in job.recent.iter().rev().take(12).enumerate() {
                if overlap(&c.artists, artists) {
                    density += 1;
                    if back < 8 && distance == 0.0 {
                        distance = DISTANCE[back];
                    }
                }
            }
            score -= distance;
            score -= if density >= 2 {
                (density - 1) as f64 * 24.0
            } else {
                0.0
            };
            let count = c
                .artists
                .iter()
                .map(|&id| job.counts[id])
                .fold(0.0_f64, f64::max);
            score -= count * 6.0;
            if previous_source != 0 && c.source != 0 && previous_source != c.source {
                score += 0.5;
            }
            if c.album {
                score += 0.4;
            }
            if c.duration {
                score += 0.3;
            }
            score -= c.version;
            if c.non_song {
                score -= 5.0;
            }
            score -= index as f64 * 0.001;
            if score > best_score {
                best_score = score;
                best_index = index;
            }
        }
        let id = remaining.remove(best_index);
        let chosen = &job.candidates[id];
        familiarity_counts[chosen.familiarity] += 1.0;
        selected.push(id);
        job.previous_liked = chosen.liked;
        previous_source = chosen.source;
        previous_music = Some(&chosen.profile);
        job.recent.push(chosen.artists.clone());
        if job.recent.len() > 12 {
            job.recent.remove(0);
        }
        for &artist in &chosen.artists {
            job.counts[artist] += 1.0;
        }
        remaining.retain(|&other| {
            job.pairs[chosen.matrix_index * job.matrix_count + job.candidates[other].matrix_index]
                != 1
        });
    }
    selected
        .iter()
        .flat_map(|&id| (id as u32).to_le_bytes())
        .collect()
}

#[cfg(test)]
mod confidence_tests {
    use super::*;
    #[test]
    fn uncertain_opposition_has_a_smaller_transition_penalty() {
        let strong = Profile {
            energy: 1.0,
            styles: vec![1],
        };
        let opposite = Profile {
            energy: -1.0,
            styles: vec![1],
        };
        let weak = Profile {
            energy: -0.25,
            styles: vec![1],
        };
        assert!((transition(&strong, Some(&opposite), 0) + 0.7).abs() < 1e-10);
        assert!(transition(&strong, Some(&weak), 0) > transition(&strong, Some(&opposite), 0));
    }
}
