use serde::{Deserialize, Serialize};
use serde_json::Value;

const LIMIT: usize = 128;
const MAX_AGE_MS: f64 = 30.0 * 86_400_000.0;
const SAMPLE_RATE: f64 = 48_000.0;

#[derive(Deserialize, Serialize)]
struct Profile {
    db: f64,
    at: f64,
    #[serde(default)]
    validated: bool,
}

type Profiles = Vec<(String, Profile)>;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Measurement {
    gain_db: Option<f64>,
    blocks: u64,
    samples: u64,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Analysis {
    previous: Option<Measurement>,
    profile_db: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Update {
    analysis: Analysis,
    persist_db: Option<f64>,
    live_db: Option<f64>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Restore {
        raw: String,
        now: f64,
    },
    Read {
        rows: Profiles,
        key: String,
        now: f64,
    },
    Write {
        rows: Profiles,
        key: String,
        db: Option<f64>,
        now: f64,
        #[serde(default)]
        provisional: bool,
    },
    Analyze {
        stats: Measurement,
        analysis: Option<Analysis>,
        duration: Option<f64>,
        ended: bool,
        #[serde(rename = "appliedDb")]
        applied_db: f64,
    },
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.encode_utf16().take(160).count() < 160
}

fn is_fresh(at: f64, now: f64) -> bool {
    at <= now && now - at < MAX_AGE_MS
}

fn clamp_db(db: f64) -> f64 {
    db.clamp(-24.0, 18.0)
}

pub fn multiplier(db: f64) -> f64 {
    if db.is_finite() {
        10.0_f64.powf(clamp_db(db) / 20.0)
    } else {
        1.0
    }
}

fn restore(raw: &str, now: f64) -> Profiles {
    if raw.encode_utf16().take(40_001).count() > 40_000 {
        return Vec::new();
    }
    let Ok(values) = serde_json::from_str::<Vec<Value>>(raw) else {
        return Vec::new();
    };
    let keep_from = values.len().saturating_sub(LIMIT);
    let mut profiles = Vec::new();
    for (key, profile) in values
        .into_iter()
        .skip(keep_from)
        .filter_map(|row| serde_json::from_value::<(String, Profile)>(row).ok())
    {
        if valid_key(&key) && profile.db == clamp_db(profile.db) && is_fresh(profile.at, now) {
            if let Some((_, current)) = profiles.iter_mut().find(|(saved, _)| saved == &key) {
                *current = profile;
            } else {
                profiles.push((key, profile));
            }
        }
    }
    profiles
}

fn is_stable(stats: Measurement, previous: Option<Measurement>, gain: f64) -> bool {
    previous.is_some_and(|earlier| {
        stats.samples.saturating_sub(earlier.samples) >= 36_000
            && earlier.gain_db.is_some_and(|db| (gain - db).abs() <= 1.0)
    })
}

fn analyze(
    stats: Measurement,
    mut analysis: Analysis,
    duration: Option<f64>,
    ended: bool,
    applied_db: f64,
) -> Update {
    let seconds = stats.samples as f64 / SAMPLE_RATE;
    let mut persist_db = None;
    let mut live_db = None;
    if let Some(gain) = stats.gain_db {
        let stable = is_stable(stats, analysis.previous, gain);
        let complete = ended
            && stats.blocks >= 27
            && duration.is_some_and(|duration| duration > 0.0 && seconds >= duration * 0.9);
        if complete
            || (analysis.profile_db.is_none() && stable && seconds >= 12.0 && stats.blocks >= 80)
        {
            let db = clamp_db(gain);
            if analysis.profile_db != Some(db) {
                persist_db = Some(db);
                analysis.profile_db = Some(db);
            }
        }
        if !ended {
            // A stable loud opening can be softened promptly. A boost needs the longer
            // measurement, so a quiet intro does not cause a surge when the rest begins.
            let provisional = (stable && seconds >= 6.0 && stats.blocks >= 50 && gain <= -3.0)
                .then(|| gain.max(-6.0).min(applied_db));
            live_db = analysis
                .profile_db
                .or(provisional)
                .filter(|db| (db - applied_db).abs() >= 0.25);
        }
    }
    // Pause and seek can send repeated reports without adding any PCM.
    if analysis
        .previous
        .is_none_or(|previous| stats.samples.saturating_sub(previous.samples) >= 36_000)
    {
        analysis.previous = Some(stats);
    }
    Update {
        analysis,
        persist_db,
        live_db,
    }
}

pub fn run(bytes: &[u8]) -> Option<Vec<u8>> {
    match serde_json::from_slice(bytes).ok()? {
        Request::Restore { raw, now } => serde_json::to_vec(&restore(&raw, now)).ok(),
        Request::Read { rows, key, now } => {
            let profile = rows
                .into_iter()
                .find(|(saved, entry)| saved == &key && is_fresh(entry.at, now))
                .map(|(_, entry)| entry);
            serde_json::to_vec(&profile).ok()
        }
        Request::Write {
            mut rows,
            key,
            db,
            now,
            provisional,
        } => {
            let Some(db) = db else {
                return Some(b"null".to_vec());
            };
            if !valid_key(&key) {
                return Some(b"null".to_vec());
            }
            if provisional
                && rows.iter().any(|(saved, entry)| {
                    saved == &key && entry.validated && is_fresh(entry.at, now)
                })
            {
                return Some(b"null".to_vec());
            }
            rows.retain(|(saved, entry)| saved != &key && is_fresh(entry.at, now));
            rows.push((
                key,
                Profile {
                    db: clamp_db(db),
                    at: now,
                    validated: !provisional,
                },
            ));
            let keep_from = rows.len().saturating_sub(LIMIT);
            serde_json::to_vec(&rows[keep_from..]).ok()
        }
        Request::Analyze {
            stats,
            analysis,
            duration,
            ended,
            applied_db,
        } => serde_json::to_vec(&analyze(
            stats,
            analysis.unwrap_or_default(),
            duration,
            ended,
            applied_db,
        ))
        .ok(),
    }
}
