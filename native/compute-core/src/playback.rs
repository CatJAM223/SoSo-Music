use crate::{dispatch_packet, Cursor};

#[no_mangle]
pub extern "C" fn playback_fade_volume(volume: f64, progress: f64, fade_in: u32) -> f64 {
    let angle = (progress + 0.0).clamp(0.0, 1.0) * std::f64::consts::FRAC_PI_2;
    volume
        * if fade_in != 0 {
            angle.sin()
        } else {
            angle.cos()
        }
}

#[no_mangle]
pub extern "C" fn playback_near_end_fade(
    position: f64,
    duration: f64,
    seconds: f64,
    fading: u32,
    playing: u32,
    repeat_one: u32,
    stop_at_end: u32,
) -> u32 {
    u32::from(
        playing != 0
            && repeat_one == 0
            && stop_at_end == 0
            && seconds > 0.0
            && duration > 15.0
            && position >= duration - seconds
            && fading == 0,
    )
}

#[no_mangle]
pub extern "C" fn playback_threshold(duration: f64) -> f64 {
    if duration.is_finite() && duration > 0.0 {
        (duration / 2.0).min(30.0)
    } else {
        30.0
    }
}

#[no_mangle]
pub extern "C" fn playback_listened(
    previous: f64,
    position: f64,
    elapsed: f64,
    rate: f64,
    playing: u32,
    seeking: u32,
) -> f64 {
    let delta = position - previous;
    if playing == 0 || seeking != 0 || !delta.is_finite() || delta <= 0.0 || elapsed.is_nan() {
        return 0.0;
    }
    let allowed = elapsed.max(0.0) * rate.max(1.0) + 0.75;
    if delta <= allowed {
        delta
    } else {
        0.0
    }
}

#[no_mangle]
pub extern "C" fn playback_position(position: f64, duration: f64) -> f64 {
    if !position.is_finite() || position <= 0.0 {
        return 0.0;
    }
    if duration > 0.0 && duration.is_finite() {
        position.min(duration)
    } else {
        position
    }
}

#[derive(Default)]
struct Watchdog {
    position: f64,
    since: Option<f64>,
    attempts: u32,
}

impl Watchdog {
    fn observe(&mut self, position: f64, now: f64, progressing: bool) -> u8 {
        if !progressing || !position.is_finite() || !now.is_finite() {
            self.since = None;
            return 0;
        }
        let Some(since) = self
            .since
            .filter(|&since| (position - self.position).abs() <= 0.05 && now >= since)
        else {
            self.position = position;
            self.since = Some(now);
            return 0;
        };
        if self.attempts >= 3 || now - since < 4000.0 {
            return 0;
        }
        self.since = Some(now);
        self.position = position;
        self.attempts += 1;
        self.attempts as u8
    }
}

fn watchdog_packet(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut input = Cursor { bytes, offset: 0 };
    let flags = input.word()?;
    let position = input.float()?;
    let now = input.float()?;
    let mut state = Watchdog::default();
    if !input.finished() {
        state.position = input.float()?;
        let since = input.float()?;
        state.since = since.is_finite().then_some(since);
        state.attempts = input.word()?;
    }
    if !input.finished() {
        return None;
    }
    if flags & 2 != 0 {
        state.attempts = 0;
    }
    if flags & 6 != 0 {
        state.since = None;
    }
    let result = state.observe(position, now, flags & 1 != 0);
    let mut output = Vec::with_capacity(21);
    output.push(result);
    output.extend_from_slice(&state.position.to_le_bytes());
    output.extend_from_slice(&state.since.unwrap_or(f64::NAN).to_le_bytes());
    output.extend_from_slice(&state.attempts.to_le_bytes());
    Some(output)
}

#[no_mangle]
pub extern "C" fn audio_watchdog(length: usize) -> i32 {
    dispatch_packet(length, watchdog_packet)
}
