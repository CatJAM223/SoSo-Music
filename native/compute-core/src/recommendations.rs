//! Recommendation decisions shared by the main process and renderer. No JS fallback.

/// Session steering requires corroboration and never overwhelms fatigue/dislikes.
#[no_mangle]
pub extern "C" fn wave_session_affinity(independent_matches: u32) -> f64 {
    if independent_matches < 2 {
        0.0
    } else {
        (independent_matches as f64 * 0.5).min(2.0)
    }
}

#[no_mangle]
pub extern "C" fn wave_duration_allowed(duration: f64) -> u32 {
    u32::from(duration.is_finite() && (duration == 0.0 || (30.0..=600.0).contains(&duration)))
}

/// Brief auditions cool down for six hours; substantial listening for one day.
#[no_mangle]
pub extern "C" fn wave_memory_ttl(seconds: f64, duration: f64) -> f64 {
    if !seconds.is_finite() || seconds < 0.5 {
        return 0.0;
    }
    let substantial = if duration.is_finite() && duration > 0.0 {
        (duration * 0.5).min(60.0)
    } else {
        60.0
    };
    if seconds >= substantial {
        86_400_000.0
    } else {
        21_600_000.0
    }
}

#[no_mangle]
pub extern "C" fn daily_refill(count: u32, attempt: u32, added: u32) -> u32 {
    u32::from(count < 5 && attempt < 3 && (attempt == 0 || added > 0))
}

#[no_mangle]
pub extern "C" fn daily_cache_fresh(count: u32, age_ms: f64) -> u32 {
    u32::from(count >= 5 || (age_ms.is_finite() && (0.0..300_000.0).contains(&age_ms)))
}

#[no_mangle]
pub extern "C" fn daily_artist_feedback(count: u32) -> f64 {
    -0.75 * count.min(2) as f64
}

#[no_mangle]
pub extern "C" fn wave_search_limit(base: u32, exposed: u32, attempt: u32) -> u32 {
    base.saturating_add(exposed.saturating_mul(2))
        .saturating_add(attempt.saturating_mul(15))
        .min(40)
}

#[no_mangle]
pub extern "C" fn wave_search_retry(count: u32, attempt: u32) -> u32 {
    u32::from(count < 15 && attempt < 2)
}

#[no_mangle]
pub extern "C" fn taste_age_weight(age_ms: f64) -> f64 {
    if !age_ms.is_finite() {
        return 0.0;
    }
    0.5_f64.powf(age_ms.max(0.0) / (90.0 * 86_400_000.0))
}

#[no_mangle]
pub extern "C" fn taste_history_score(raw: f64, known: f64, weighted: f64, legacy_age: f64) -> f64 {
    if !raw.is_finite() || !known.is_finite() || !weighted.is_finite() {
        return 0.0;
    }
    (raw - known).clamp(-12.0, 12.0) * taste_age_weight(legacy_age) + weighted
}

#[no_mangle]
pub extern "C" fn album_match_score(
    valid: u32,
    exact: u32,
    contained: u32,
    wanted_version: u32,
    actual_version: u32,
) -> u32 {
    if valid == 0 {
        0
    } else if exact != 0 {
        3
    } else if contained != 0 && wanted_version == actual_version {
        1
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_affinity_requires_corroboration_and_is_bounded() {
        assert_eq!(wave_session_affinity(0), 0.0);
        assert_eq!(wave_session_affinity(1), 0.0);
        assert_eq!(wave_session_affinity(2), 1.0);
        assert_eq!(wave_session_affinity(u32::MAX), 2.0);
    }
    #[test]
    fn bounded_history_and_edition_compatibility() {
        assert!((taste_age_weight(90.0 * 86_400_000.0) - 0.5).abs() < 1e-10);
        assert_eq!(taste_history_score(1000.0, 0.0, 0.0, 0.0), 12.0);
        assert_eq!(taste_history_score(4.0, 4.0, 2.0, 0.0), 2.0);
        assert_eq!(taste_history_score(0.0, 0.0, 0.0, 0.0), 0.0);
        assert_eq!(album_match_score(1, 1, 1, 0, 0), 3);
        assert_eq!(album_match_score(1, 0, 1, 0, 1), 0);
        assert_eq!(wave_search_limit(10, 0, 2), 40);
        assert_eq!(wave_search_limit(10, 500, 2), 40);
    }
    #[test]
    fn duration_and_audition_boundaries() {
        assert_eq!(wave_duration_allowed(600.0), 1);
        assert_eq!(wave_duration_allowed(600.01), 0);
        assert_eq!(wave_duration_allowed(f64::NAN), 0);
        assert_eq!(wave_memory_ttl(0.49, 180.0), 0.0);
        assert_eq!(wave_memory_ttl(2.0, 180.0), 21_600_000.0);
        assert_eq!(wave_memory_ttl(60.0, 180.0), 86_400_000.0);
        assert_eq!(daily_cache_fresh(2, 300_000.0), 0);
        assert_eq!(daily_cache_fresh(5, 864_000.0), 1);
        assert_eq!(daily_refill(3, 3, 25), 0);
        assert_eq!(daily_refill(3, 1, 0), 0);
    }
}
