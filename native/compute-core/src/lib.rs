//! Batched song-family matching. No host imports, network, storage or account data.
//! UTF-16 units intentionally preserve the reference JavaScript typo semantics.
use std::cell::RefCell;
pub mod app_release;
mod daily;
mod demux;
mod discovery;
mod import_match;
mod library;
mod loudness;
mod lyrics;
mod metadata;
mod playback;
mod queue;
mod ranking;
mod recommendations;
mod recording_loudness;
pub use library::{library_migrations, LIBRARY_SCHEMA};
pub use recommendations::{taste_age_weight, taste_history_score};
mod search;
mod sequence;
mod wave_learning;
mod wave_memory;
mod wave_pool;
mod wave_preferences;
mod wave_refresh;
mod wave_scheduler;
const MAX_INPUT: usize = 8 * 1024 * 1024;
const MAX_CANDIDATES: usize = 4096;
const MAX_SONGS: usize = 8192;
thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}
struct Token {
    units: Vec<u16>,
    numeric: bool,
}
struct Song {
    tokens: Vec<usize>,
    artists: Vec<u32>,
    variants: Vec<u32>,
    duration: f64,
    distinctive: bool,
}
struct Job {
    candidates: Vec<Song>,
    recent: Vec<Song>,
    offered: Vec<Song>,
    tokens: Vec<Token>,
}
impl Job {
    fn prepare(&mut self) -> bool {
        self.candidates
            .iter_mut()
            .chain(&mut self.recent)
            .chain(&mut self.offered)
            .all(|song| prepare(song, &self.tokens))
    }
}
fn contains<T: PartialEq>(values: &[T], value: &T) -> bool {
    values.contains(value)
}
fn prepare(song: &mut Song, tokens: &[Token]) -> bool {
    if song.tokens.len() > 128
        || song.artists.len() > 64
        || song.variants.len() > 64
        || song.tokens.iter().any(|&index| index >= tokens.len())
        || !song.duration.is_finite()
    {
        return false;
    }
    let distinct = song
        .tokens
        .iter()
        .enumerate()
        .filter(|(i, value)| !song.tokens[..*i].contains(value))
        .count();
    song.distinctive =
        distinctive_title(distinct, song.tokens.iter().map(|&i| tokens[i].units.len()));
    true
}
fn distinctive_title(distinct: usize, lengths: impl Iterator<Item = usize>) -> bool {
    if distinct < 3 {
        return false;
    }
    let (total, long) = lengths.fold((0, 0), |(total, long), size| {
        (total + size, long + usize::from(size >= 4))
    });
    total >= 16 && long >= 2
}
fn one_character_apart(a: &Token, b: &Token) -> bool {
    let a_units = &a.units;
    let b_units = &b.units;
    if a.numeric
        || b.numeric
        || a_units.len().min(b_units.len()) < 5
        || a_units.len().abs_diff(b_units.len()) > 1
    {
        return false;
    }
    let (mut i, mut j, mut differences) = (0, 0, 0);
    while i < a_units.len() && j < b_units.len() {
        if a_units[i] == b_units[j] {
            i += 1;
            j += 1;
            continue;
        }
        differences += 1;
        if differences > 1 {
            return false;
        }
        if a_units.len() >= b_units.len() {
            i += 1;
        }
        if b_units.len() >= a_units.len() {
            j += 1;
        }
    }
    differences + usize::from(i < a_units.len() || j < b_units.len()) <= 1
}
fn tokens_match(a: &Token, b: &Token) -> bool {
    if a.units == b.units {
        return true;
    }
    let maximum = if a.units.len() >= 8 {
        2
    } else if a.units.len() >= 4 {
        1
    } else {
        0
    };
    if maximum == 0 || a.units.len().abs_diff(b.units.len()) > maximum {
        return false;
    }
    let mut previous: Vec<usize> = (0..=b.units.len()).collect();
    // Preserve the existing recurrence exactly. Changing fuzzy matching is a separate behavior change.
    for i in 1..=a.units.len() {
        let mut current = i;
        let mut best = current;
        for j in 1..=b.units.len() {
            let temporary = previous[j];
            previous[j] = (previous[j] + 1)
                .min(current + 1)
                .min(previous[j - 1] + usize::from(a.units[i - 1] != b.units[j - 1]));
            current = temporary;
            best = best.min(previous[j]);
        }
        if best > maximum {
            return false;
        }
    }
    previous[b.units.len()] <= maximum
}
fn duplicate_recording(a: &Song, b: &Song, tokens: &[Token]) -> bool {
    if a.duration > 0.0 && b.duration > 0.0 && (a.duration - b.duration).abs() > 8.0 {
        return false;
    }
    matching_recording_titles(a, b, tokens)
}

fn matching_recording_titles(a: &Song, b: &Song, tokens: &[Token]) -> bool {
    if a.tokens.is_empty()
        || b.tokens.is_empty()
        || a.variants.len() != b.variants.len()
        || a.variants.iter().any(|v| !contains(&b.variants, v))
    {
        return false;
    }
    let (small, large) = if a.tokens.len() <= b.tokens.len() {
        (a, b)
    } else {
        (b, a)
    };
    let overlapping = small
        .tokens
        .iter()
        .filter(|&&index| {
            contains(&large.tokens, &index)
                || (tokens[index].units.len() >= 4
                    && large
                        .tokens
                        .iter()
                        .any(|&other| tokens_match(&tokens[index], &tokens[other])))
        })
        .count();
    if overlapping == 0 {
        return false;
    }
    let coefficient = overlapping as f64 / small.tokens.len() as f64;
    coefficient >= 0.99 || (coefficient >= 0.75 && small.tokens.len() >= 3)
}
fn same_song(a: &Song, b: &Song, tokens: &[Token]) -> bool {
    let (small, large) = if a.tokens.len() <= b.tokens.len() {
        (a, b)
    } else {
        (b, a)
    };
    if !a.artists.iter().any(|artist| contains(&b.artists, artist)) {
        if a.tokens.len() != b.tokens.len() || !a.distinctive || !b.distinctive {
            return false;
        }
        let mut differences = 0;
        return a.tokens.iter().zip(&b.tokens).all(|(&left, &right)| {
            if left == right {
                return true;
            }
            differences += 1;
            differences <= 1 && one_character_apart(&tokens[left], &tokens[right])
        });
    }
    if small.tokens.len() != large.tokens.len() {
        // A distinctive single-word name can be a shorthand for a lyric title on
        // collaborative re-uploads. Require matching credits and usable runtimes.
        return small.tokens.len() == 1
            && (3..=6).contains(&large.tokens.len())
            && large.tokens.last() == small.tokens.first()
            && tokens[small.tokens[0]].units.len() >= 6
            && !tokens[small.tokens[0]].numeric
            && small.artists.len() >= 2
            && large.artists.len() >= 2
            && a.duration > 0.0
            && b.duration > 0.0
            && (a.duration - b.duration).abs() <= 20.0_f64.min(a.duration.max(b.duration) * 0.18);
    }
    if matching_recording_titles(a, b, tokens) {
        return true;
    }
    small.tokens.len() >= 2
        && small
            .tokens
            .iter()
            .any(|index| contains(&large.tokens, index))
        && small.tokens.iter().all(|&index| {
            contains(&large.tokens, &index)
                || large
                    .tokens
                    .iter()
                    .any(|&other| one_character_apart(&tokens[index], &tokens[other]))
        })
}

struct Cursor<'a> {
    bytes: &'a [u8],
    offset: usize,
}
impl<'a> Cursor<'a> {
    fn finished(&self) -> bool {
        self.offset == self.bytes.len()
    }
    fn float(&mut self) -> Option<f64> {
        let low = self.word()? as u64;
        let high = self.word()? as u64;
        Some(f64::from_bits(low | (high << 32)))
    }
    fn word(&mut self) -> Option<u32> {
        let end = self.offset.checked_add(4)?;
        let value = u32::from_le_bytes(self.bytes.get(self.offset..end)?.try_into().ok()?);
        self.offset = end;
        Some(value)
    }
    fn indices(&mut self, count: usize) -> Option<Vec<u32>> {
        (0..count).map(|_| self.word()).collect()
    }
    fn text(&mut self) -> Option<&'a str> {
        let length = self.word()? as usize;
        let end = self.offset.checked_add(length)?;
        let value = std::str::from_utf8(self.bytes.get(self.offset..end)?).ok()?;
        self.offset = end;
        Some(value)
    }
    fn song(&mut self) -> Option<Song> {
        let token_count = self.word()? as usize;
        let artist_count = self.word()? as usize;
        let variant_count = self.word()? as usize;
        if token_count > 128 || artist_count > 64 || variant_count > 64 {
            return None;
        }
        let duration = self.float()?;
        if !duration.is_finite() {
            return None;
        }
        let tokens = self
            .indices(token_count)?
            .into_iter()
            .map(|v| v as usize)
            .collect();
        Some(Song {
            tokens,
            artists: self.indices(artist_count)?,
            variants: self.indices(variant_count)?,
            duration,
            distinctive: false,
        })
    }
}
fn read_decision(bytes: &[u8]) -> Option<(Job, Cursor<'_>)> {
    let mut cursor = Cursor { bytes, offset: 0 };
    let size = cursor.word()? as usize;
    let end = 4usize.checked_add(size)?;
    let job = read_job(bytes.get(4..end)?)?;
    cursor.offset = end;
    Some((job, cursor))
}
fn read_job(bytes: &[u8]) -> Option<Job> {
    let mut cursor = Cursor { bytes, offset: 0 };
    if cursor.word()? != 0x534f534f || cursor.word()? != 2 {
        return None;
    }
    let count = cursor.word()? as usize;
    let recent_count = cursor.word()? as usize;
    let offered_count = cursor.word()? as usize;
    let token_count = cursor.word()? as usize;
    if count > MAX_SONGS
        || recent_count > MAX_CANDIDATES
        || offered_count > MAX_CANDIDATES
        || token_count > 65536
    {
        return None;
    }
    let mut tokens = Vec::with_capacity(token_count);
    let mut total_units = 0;
    for _ in 0..token_count {
        let length = cursor.word()? as usize;
        let numeric = cursor.word()?;
        total_units += length;
        if length > 1024 || total_units > 1048576 || numeric > 1 {
            return None;
        }
        let units: Option<Vec<u16>> = (0..length)
            .map(|_| u16::try_from(cursor.word()?).ok())
            .collect();
        tokens.push(Token {
            units: units?,
            numeric: numeric == 1,
        });
    }
    let candidates: Option<Vec<Song>> = (0..count).map(|_| cursor.song()).collect();
    let recent: Option<Vec<Song>> = (0..recent_count).map(|_| cursor.song()).collect();
    let offered: Option<Vec<Song>> = (0..offered_count).map(|_| cursor.song()).collect();
    if cursor.offset != bytes.len() {
        return None;
    }
    Some(Job {
        candidates: candidates?,
        recent: recent?,
        offered: offered?,
        tokens,
    })
}

fn calculate_job(mut job: Job) -> Option<Vec<u8>> {
    let count = job.candidates.len();
    if count > MAX_CANDIDATES
        || job.recent.len() > MAX_CANDIDATES
        || job.offered.len() > MAX_CANDIDATES
        || job.tokens.len() > 65536
        || job.tokens.iter().any(|token| token.units.len() > 1024)
        || job
            .tokens
            .iter()
            .map(|token| token.units.len())
            .sum::<usize>()
            > 1048576
    {
        return None;
    }
    for song in job
        .candidates
        .iter_mut()
        .chain(job.recent.iter_mut())
        .chain(job.offered.iter_mut())
    {
        if !prepare(song, &job.tokens) {
            return None;
        }
    }
    let mut output = vec![0; count * count + count * 2];
    for (index, candidate) in job.candidates.iter().enumerate() {
        output[index] = u8::from(
            job.recent
                .iter()
                .any(|song| same_song(song, candidate, &job.tokens)),
        );
        output[count + index] = u8::from(
            job.offered
                .iter()
                .any(|song| same_song(song, candidate, &job.tokens)),
        );
        for (other_index, other) in job.candidates.iter().enumerate() {
            // Ordered matrix: the reference fuzzy comparison is not assumed symmetric.
            output[2 * count + index * count + other_index] =
                u8::from(same_song(candidate, other, &job.tokens));
        }
    }
    Some(output)
}
#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    15
}

#[no_mangle]
pub extern "C" fn lyrics(length: usize) -> i32 {
    dispatch_packet(length, lyrics::run)
}

#[no_mangle]
pub extern "C" fn loudness_profile(length: usize) -> i32 {
    dispatch_packet(length, recording_loudness::run)
}

#[no_mangle]
pub extern "C" fn loudness_multiplier(db: f64) -> f64 {
    recording_loudness::multiplier(db)
}

#[no_mangle]
pub extern "C" fn queue_policy(length: usize) -> i32 {
    dispatch_packet(length, queue::run)
}

#[no_mangle]
pub extern "C" fn queue_prefetch(
    length: f64,
    current: f64,
    offset: f64,
    wrap: u32,
    shuffled: u32,
    shuffled_index: f64,
    accepted: f64,
    count: u32,
) -> f64 {
    queue::prefetch(
        length,
        current,
        offset,
        wrap != 0,
        shuffled != 0,
        shuffled_index,
        accepted,
        count,
    )
}
fn dispatch_packet(length: usize, run: impl FnOnce(&[u8]) -> Option<Vec<u8>>) -> i32 {
    OUTPUT.with(|output| output.borrow_mut().clear());
    INPUT.with(|input| {
        let input = input.borrow();
        let Some(result) = input
            .get(..length)
            .filter(|_| length <= MAX_INPUT)
            .and_then(run)
        else {
            return -1;
        };
        let size = result.len() as i32;
        OUTPUT.with(|output| *output.borrow_mut() = result);
        size
    })
}
#[no_mangle]
pub extern "C" fn reserve(length: usize) -> usize {
    if length > MAX_INPUT {
        return 0;
    }
    INPUT.with(|input| {
        let mut input = input.borrow_mut();
        input.resize(length, 0);
        input.as_mut_ptr() as usize
    })
}
#[no_mangle]
pub extern "C" fn calculate(length: usize) -> i32 {
    OUTPUT.with(|output| output.borrow_mut().clear());
    if length > MAX_INPUT {
        return -1;
    }
    INPUT.with(|input| {
        let input = input.borrow();
        let Some(bytes) = input.get(..length) else {
            return -1;
        };
        let Some(job) = read_job(bytes) else {
            return -1;
        };
        let Some(result) = calculate_job(job) else {
            return -1;
        };
        let size = result.len();
        OUTPUT.with(|output| *output.borrow_mut() = result);
        size as i32
    })
}
#[no_mangle]
pub extern "C" fn output_ptr() -> usize {
    OUTPUT.with(|output| output.borrow().as_ptr() as usize)
}

#[no_mangle]
pub extern "C" fn compare_songs(length: usize) -> i32 {
    OUTPUT.with(|output| output.borrow_mut().clear());
    INPUT.with(|input| {
        let input = input.borrow();
        let Some(bytes) = input.get(..length).filter(|_| length <= MAX_INPUT) else {
            return -1;
        };
        let Some(mut job) = read_job(bytes) else {
            return -1;
        };
        // Compare every left row to the final right row.
        // Two-row packets retain exactly the original one-byte result and directed semantics.
        if !(2..=65).contains(&job.candidates.len())
            || !job.recent.is_empty()
            || !job.offered.is_empty()
        {
            return -1;
        }
        for song in &mut job.candidates {
            if !prepare(song, &job.tokens) {
                return -1;
            }
        }
        let right = job.candidates.last().unwrap();
        let flags: Vec<u8> = job.candidates[..job.candidates.len() - 1]
            .iter()
            .map(|left| {
                u8::from(same_song(left, right, &job.tokens))
                    | (u8::from(duplicate_recording(left, right, &job.tokens)) << 1)
                    | (u8::from(left.distinctive) << 2)
            })
            .collect();
        let size = flags.len();
        OUTPUT.with(|output| *output.borrow_mut() = flags);
        size as i32
    })
}

#[no_mangle]
pub extern "C" fn recording_match(length: usize) -> i32 {
    OUTPUT.with(|output| output.borrow_mut().clear());
    INPUT.with(|input| {
        let input = input.borrow();
        let Some(bytes) = input.get(..length).filter(|_| length <= MAX_INPUT) else {
            return -1;
        };
        let Some(job) = read_job(bytes) else {
            return -1;
        };
        if job.candidates.len() != 2 || !job.recent.is_empty() || !job.offered.is_empty() {
            return -1;
        }
        let left = &job.candidates[0];
        let right = &job.candidates[1];
        if left.tokens.len() != 2
            || right.tokens.len() != 2
            || left
                .tokens
                .iter()
                .chain(right.tokens.iter())
                .any(|&i| i >= job.tokens.len())
        {
            return -1;
        }
        let valid = !job.tokens[left.tokens[0]].units.is_empty() && !left.artists.is_empty();
        let same_title = left.tokens[0] == right.tokens[0];
        let same_artist = left.artists == right.artists;
        let gap = (left.duration - right.duration).abs();
        let duration_ok = left.duration <= 0.0
            || right.duration <= 0.0
            || gap <= 15.0_f64.min(5.0_f64.max(left.duration * 0.07));
        let imported = valid
            && duration_ok
            && ((same_title && same_artist) || left.tokens[1] == right.tokens[0]);
        let canonical = valid
            && same_title
            && same_artist
            && left.duration > 0.0
            && right.duration > 0.0
            && gap <= 2.0;
        OUTPUT.with(|output| {
            *output.borrow_mut() = vec![u8::from(imported) | (u8::from(canonical) << 1)]
        });
        1
    })
}

/// 0=skip, 1=ended, 2=interrupted, 3=error. Only actual listening changes taste.
#[no_mangle]
pub extern "C" fn wave_feedback(played: f64, duration: f64, reason: u32, mood: u32) -> f64 {
    if !played.is_finite() || played < 0.5 || reason > 1 {
        return 0.0;
    }
    let known = duration.is_finite() && duration > 0.0;
    let fraction = if known { played / duration } else { 0.0 };
    if known && fraction >= 0.95 {
        return 0.35;
    }
    if known && fraction >= 0.8 {
        return 0.2;
    }
    if reason == 1 {
        return 0.0;
    }
    let threshold = if known {
        25.0_f64.min(duration * 0.15)
    } else {
        15.0
    };
    if played >= threshold {
        return 0.0;
    }
    let immediate = if known {
        10.0_f64.min(duration * 0.05)
    } else {
        5.0
    };
    let rejection = if played < immediate { -0.6 } else { -0.35 };
    if mood == 3 {
        rejection * 0.5
    } else {
        rejection
    }
}
