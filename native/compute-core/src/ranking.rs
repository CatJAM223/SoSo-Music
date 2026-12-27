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
    pub(super) novelty_setting: Option<usize>,
    pub(super) adjustment: f64,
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
// Separate song familiarity from genre proximity. A new artist in the
// listener's favourite genre is still a discovery.
fn station_targets(
    mood: usize,
    setting: usize,
    adjustment: f64,
    candidates: &[Candidate],
) -> [f64; 3] {
    let mut weights = match mood {
        1 | 2 => [0.30, 0.35, 0.35],
        3 => [0.05, 0.15, 0.80],
        4 => [0.25, 0.25, 0.50],
        _ => [0.35, 0.35, 0.30],
    };
    // Priors express the selected mode. Learn from actual feedback and the
    // requested novelty, then redistribute missing classes among available ones.
    let learned = if adjustment.is_finite() {
        adjustment.clamp(-0.2, 0.2)
    } else {
        0.0
    };
    let shift = (learned + [-0.16, 0.0, 0.16][setting]).clamp(-0.3, 0.3);
    let mut support = [0usize; 3];
    let mut feedback = [0.0; 3];
    for c in candidates {
        support[c.familiarity] += 1;
        feedback[c.familiarity] += (c.feedback / 12.0).clamp(-1.0, 1.0);
    }
    for i in 0..3 {
        let signal = feedback[i] / (support[i] as f64 + 3.0);
        weights[i] *= (signal + (i as f64 - 1.0) * 3.0 * shift).exp();
    }
    if support[1] == 0 {
        weights[2] += weights[1];
        weights[1] = 0.0;
    }
    for i in 0..3 {
        if support[i] == 0 {
            weights[i] = 0.0;
        }
    }
    let mass = weights.iter().sum::<f64>().max(f64::EPSILON);
    weights.map(|w| w / mass)
}

pub(super) fn calculate(mut job: Job) -> Vec<u8> {
    const DISTANCE: [f64; 8] = [48.0, 40.0, 32.0, 24.0, 18.0, 12.0, 8.0, 4.0];
    let mut remaining: Vec<usize> = (0..job.candidates.len()).collect();
    let mut selected: Vec<usize> = Vec::with_capacity(job.limit);
    let mut previous_source = 0;
    let mut source_run = 0;
    let mut previous_music = job.previous.as_ref();
    let mut familiarity_counts = [0.0; 3];
    let station = job.candidates.iter().any(|entry| entry.mode_group != 0);
    let targets = job
        .novelty_setting
        .filter(|_| station && job.mood != 5)
        .map(|setting| station_targets(job.mood, setting, job.adjustment, &job.candidates));
    let spacing = if job.candidates.len() >= 30 { 9 } else { 6 };
    while !remaining.is_empty() && selected.len() < job.limit {
        let position = job.offset + selected.len() as f64;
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
        // A provider without tags may only contribute screened, targeted results.
        // Keep the strongest opening, then allow an occasional alternative to a long run.
        let balance = station && source_run >= 2;
        let alternative = |i: usize| {
            let c = &job.candidates[i];
            balance
                && c.source != 0
                && c.source != previous_source
                && c.mode_group != 6
                && (opening_confidence == 0
                    || c.mode_group == 4
                    || mood_confidence(i) == opening_confidence)
        };
        let eligible = |i| {
            opening_confidence == 0 || mood_confidence(i) == opening_confidence || alternative(i)
        };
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
        // Legacy v3 packets lack recording familiarity. Keep their ABI ordering
        // separate from the current station and Favorites scores.
        let legacy_preference = job.novelty_setting.is_none().then(|| {
            ((position + 1.0) * job.novelty + job.phase + 1e-9).floor()
                == (position * job.novelty + job.phase + 1e-9).floor()
        });
        let mut best_index = 0;
        let mut best_score = f64::NEG_INFINITY;
        for (index, &id) in remaining.iter().enumerate() {
            let c = &job.candidates[id];
            if !playable(id) || (change_lead && c.opening_age == Some(0)) {
                continue;
            }
            let mut score = if let Some(targets) = targets {
                let deficit = (selected.len() as f64 + 1.0) * targets[c.familiarity]
                    - familiarity_counts[c.familiarity];
                let genre_cost = match c.mode_group {
                    6 => 15.0,
                    4 => 2.0,
                    3 if job.mood != 3 && job.mood != 4 => 3.0,
                    2 if job.mood == 3 => 3.0,
                    _ => 0.0,
                };
                deficit.clamp(-1.5, 1.5) * 12.0 - genre_cost
            } else if let Some(targets) = job.familiarity_targets {
                let deficit = (selected.len() as f64 + 1.0) * targets[c.familiarity]
                    - familiarity_counts[c.familiarity];
                deficit.clamp(-2.0, 2.0) * if job.mood == 3 { 7.0 } else { 4.0 }
            } else if job.novelty_setting.is_some() && job.mood == 5 {
                // In Favorites, follow actual saves and familiar artists regardless
                // of where the listener entered the queue.
                if c.liked {
                    4.0
                } else if c.known {
                    2.0
                } else {
                    0.0
                }
            } else if legacy_preference == Some(c.known) {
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
            if alternative(id) {
                score += if targets.is_some() {
                    8.0 + 5.0 * (source_run - 2).min(3) as f64
                } else if c.mode_group == 4 {
                    25.0
                } else {
                    8.0
                };
            }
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
            if station
                && job
                    .recent
                    .iter()
                    .rev()
                    .take(spacing - 1)
                    .any(|a| overlap(&c.artists, a))
            {
                score -= 20.0;
            }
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
        source_run = if chosen.source == previous_source {
            source_run + 1
        } else {
            1
        };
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
