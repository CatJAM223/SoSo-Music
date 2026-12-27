use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

const SPACE: &str =
    r"[\u0009-\u000D \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]";

fn is_space(ch: char) -> bool {
    ch != '\u{0085}' && (ch.is_whitespace() || ch == '\u{feff}')
}

static TIMESTAMP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([0-9]{1,6}):([0-5][0-9])(?:[.:]([0-9]{1,3}))?\]").unwrap());
static OFFSET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?i)^\[offset:{SPACE}*([+-]?[0-9]+){SPACE}*\]")).unwrap()
});
static LRC_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\[(ar|ti|al|by|offset|length|re|ve|encoding|tool):").unwrap()
});
static PLAIN_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\[(?:(?:ar|ti|al|by|offset|length|re|ve):|verse|chorus|bridge|intro|outro|hook|pre-chorus|куплет|припев|интро|аутро)").unwrap()
});
static NUMERIC_ENTITY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"&#([0-9]+);").unwrap());
static WORD_STAMP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<[0-9:.]+>|\([0-9:.]+\)").unwrap());
static WORD_TIME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<([0-9]{1,6}):([0-5][0-9])(?:[.:]([0-9]{1,3}))?>").unwrap());
static HTML_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
static ANNOTATION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{[^}]+\}").unwrap());
static SLASH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"{SPACE}*/{{1,2}}{SPACE}*")).unwrap());
static WRONG_VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?-u:\b)(live|unplugged|acoustic|cover|karaoke|instrumental|remix|bootleg|sped\s*up|",
        r"speed\s*up|nightcore|daycore|slowed?)(?-u:\b)|reverb\s*\+|slowed\s*\+|концерт|",
        r"в живую|наживую|акустик|кавер|караоке|инструментал|ремикс|замедлен|ускорен"
    ))
    .unwrap()
});
static VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?-u:\b)(remaster|version|vers|edit|deluxe|bonus|mono|stereo)(?-u:\b)|версия")
        .unwrap()
});

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    pub time: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_time: Option<f64>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Cue {
    pub index: usize,
    pub offset: f64,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Line {
    #[serde(flatten)]
    pub timing: Timing,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cues: Vec<Cue>,
}

impl Line {
    pub fn new(time: f64, text: String) -> Self {
        Self {
            timing: Timing {
                time,
                end_time: None,
            },
            text,
            cues: Vec::new(),
        }
    }
}

#[derive(Deserialize)]
pub struct Candidate {
    pub title: String,
    pub artist: String,
    pub duration: Option<f64>,
    pub synced: bool,
    pub plain: bool,
}

#[cfg(feature = "probes")]
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Clean {
        text: String,
    },
    ParseLrc {
        content: String,
    },
    ParsePlain {
        content: String,
    },
    Align {
        lines: Vec<Timing>,
        source: Option<f64>,
        track: Option<f64>,
    },
    Chords {
        lines: Vec<String>,
        tab: String,
    },
    VersionPenalty {
        name: String,
    },
    TitleScore {
        candidate: String,
        target: String,
    },
    Score {
        candidate: Candidate,
        title: String,
        artist: String,
        duration: Option<f64>,
    },
}

fn clean(text: &str) -> String {
    let decoded = text
        .replace("&amp;", "&")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&#x27;", "'")
        .replace("&quot;", "\"")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&#x2F;", "/");
    let decoded = NUMERIC_ENTITY.replace_all(&decoded, |capture: &Captures| {
        capture[1]
            .parse()
            .ok()
            .and_then(char::from_u32)
            .unwrap_or('\u{FFFD}')
            .to_string()
    });
    let word_stamps = WORD_STAMP.replace_all(&decoded, "");
    let tags = HTML_TAG.replace_all(&word_stamps, "");
    let markup = ANNOTATION.replace_all(&tags, "");
    let stripped = markup.replace(['\u{FFFD}', '\0', '\u{FEFF}', '\r'], "");
    stripped
        .split(is_space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn seconds(stamp: &Captures) -> f64 {
    let minutes: u32 = stamp[1].parse().unwrap();
    let seconds: u32 = stamp[2].parse().unwrap();
    let fraction = stamp.get(3).map_or(0.0, |part| {
        let part = part.as_str();
        f64::from(part.parse::<u32>().unwrap()) / f64::from(10_u32.pow(part.len() as u32))
    });
    f64::from(minutes * 60 + seconds) + fraction
}

// Keep enhanced LRC cues relative to the line so repeats and recording shifts
// share the same timings. The SQLite cache stores offsets in UTF-16 code units.
fn word_cues(raw: &str, text: &str, start: f64) -> Vec<Cue> {
    let mut cues = Vec::new();
    let mut cursor = 0;
    let mut rest = text;
    let mut index = 0;
    for stamp in WORD_TIME.captures_iter(raw) {
        let tag = stamp.get(0).unwrap();
        let part = clean(&raw[cursor..tag.start()]);
        let part = SLASH.replace_all(&part, " ");
        let Some(tail) = rest.strip_prefix(part.trim_matches(is_space)) else {
            return Vec::new();
        };
        let tail = tail.trim_start_matches(is_space);
        index += rest[..rest.len() - tail.len()].encode_utf16().count();
        rest = tail;
        cursor = tag.end();
        let offset = seconds(&stamp) - start;
        if offset < 0.0
            || cues
                .last()
                .is_some_and(|last: &Cue| last.offset >= offset || last.index >= index)
        {
            return Vec::new();
        }
        cues.push(Cue { index, offset });
    }
    cues
}

pub fn parse_lrc(content: &str) -> Vec<Line> {
    let offset = content
        .lines()
        .filter_map(|line| {
            OFFSET.captures(line.trim_matches(is_space))?[1]
                .parse::<f64>()
                .ok()
                .filter(|n| n.is_finite())
        })
        .next_back()
        .unwrap_or_default()
        / 1000.0;

    let mut events = Vec::new();
    for line in content.lines().map(|line| line.trim_matches(is_space)) {
        if LRC_HEADER.is_match(line) {
            continue;
        }
        let mut stamps = TIMESTAMP.captures_iter(line).peekable();
        let Some(first) = stamps.peek() else {
            continue;
        };
        let raw = TIMESTAMP.replace_all(line, "");
        let cleaned = clean(&raw);
        let text = SLASH
            .replace_all(&cleaned, " ")
            .trim_matches(is_space)
            .to_owned();
        if text.is_empty() && !raw.trim_matches(is_space).is_empty() {
            continue;
        }
        let cues = word_cues(&raw, &text, seconds(first));
        for stamp in stamps {
            let time = (seconds(&stamp) + offset).max(0.0);
            let mut line = Line::new(time, text.clone());
            line.cues = cues.clone();
            events.push(line);
        }
    }
    events.sort_by(|a, b| a.timing.time.total_cmp(&b.timing.time));
    let mut lines: Vec<Line> = Vec::with_capacity(events.len());
    for line in events {
        if !line.text.is_empty() {
            lines.push(line);
        } else if let Some(previous) = lines.last_mut() {
            if previous.timing.end_time.is_none() && line.timing.time > previous.timing.time {
                previous.timing.end_time = Some(line.timing.time);
            }
        }
    }
    lines
}

pub fn parse_plain(content: &str) -> Vec<Line> {
    content
        .lines()
        .map(clean)
        .filter(|text| !text.is_empty() && !text.starts_with("---") && !PLAIN_HEADER.is_match(text))
        .map(|text| Line::new(-1.0, text))
        .collect()
}

pub fn align(
    mut lines: Vec<Timing>,
    source: Option<f64>,
    track: Option<f64>,
) -> Option<Vec<Timing>> {
    let (source, track) = (source?, track?);
    let diff = track - source;
    if lines.len() < 4 || source <= 0.0 || track <= 0.0 || !(2.0..=15.0).contains(&diff.abs()) {
        return None;
    }
    for line in &mut lines {
        line.time = (line.time + diff).max(0.0);
        line.end_time = line.end_time.map(|time| (time + diff).max(0.0));
    }
    Some(lines)
}

pub fn version_penalty(name: &str) -> i32 {
    let name = name.to_lowercase();
    if WRONG_VERSION.is_match(&name) {
        400
    } else if VERSION.is_match(&name) {
        60
    } else {
        0
    }
}

fn normalize(name: &str) -> String {
    name.to_lowercase()
        .chars()
        .filter(|&ch| is_lyric_letter(ch))
        .collect()
}

fn is_lyric_letter(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, 'а'..='я' | 'ё')
}

fn normalize_words(text: &str) -> String {
    text.to_lowercase()
        .split(|ch| !is_lyric_letter(ch))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn match_chords(lines: Vec<String>, tab: &str) -> Vec<&str> {
    let mut tab_lines = tab.split('\n').peekable();
    let mut pairs = Vec::new();
    while let Some(chords) = tab_lines.next() {
        if !chords.contains("[ch]") {
            continue;
        }
        let Some(next) = tab_lines.peek().filter(|next| {
            let trimmed = next.trim_matches(is_space);
            !trimmed.is_empty() && !trimmed.starts_with('[') && !next.contains("[ch]")
        }) else {
            continue;
        };
        pairs.push((chords, normalize_words(next)));
        tab_lines.next();
    }

    lines
        .into_iter()
        .map(|line| {
            let line = normalize_words(&line);
            if line.is_empty() {
                return "";
            }
            let length = line.chars().count();
            let (mut best, mut highest) = ("", 0.0);
            for (chords, words) in &pairs {
                if words == &line {
                    return *chords;
                }
                if words.contains(&line) || line.contains(words) {
                    let other = words.chars().count();
                    let ratio = length.min(other) as f64 / length.max(other) as f64;
                    if ratio > highest && ratio >= 0.4 {
                        best = chords;
                        highest = ratio;
                    }
                }
            }
            best
        })
        .collect()
}

pub fn title_score(candidate: &str, target: &str) -> i32 {
    let (candidate, target) = (normalize(candidate), normalize(target));
    if candidate.is_empty() || target.is_empty() {
        0
    } else if candidate == target {
        500
    } else if candidate.chars().count() >= 4
        && target.chars().count() >= 4
        && (candidate.contains(&target) || target.contains(&candidate))
    {
        250
    } else {
        0
    }
}

pub fn score(candidate: Candidate, title: &str, artist: &str, duration: Option<f64>) -> i32 {
    let title = title_score(&candidate.title, title);
    let (candidate_artist, artist) = (normalize(&candidate.artist), normalize(artist));
    let artist_score = if candidate_artist == artist {
        400
    } else if artist.chars().count() >= 3
        && (candidate_artist.contains(&artist) || artist.contains(&candidate_artist))
    {
        200
    } else {
        0
    };
    if title == 0 || artist_score == 0 {
        return -999;
    }
    let diff = duration
        .filter(|duration| *duration > 0.0)
        .map_or(0.0, |duration| {
            (candidate.duration.unwrap_or(duration) - duration).abs()
        });
    let duration_score = if diff <= 3.0 {
        400
    } else if diff <= 6.0 {
        250
    } else if diff <= 10.0 {
        100
    } else if diff > 15.0 {
        -300
    } else {
        0
    };
    let lyrics_score = match (candidate.synced, candidate.plain) {
        (true, _) if diff <= 10.0 => 400,
        (true, _) | (false, true) => 50,
        _ => 0,
    };
    title + artist_score + duration_score + lyrics_score - version_penalty(&candidate.title)
}

#[cfg(feature = "probes")]
pub fn run(bytes: &[u8]) -> Option<Vec<u8>> {
    match serde_json::from_slice(bytes).ok()? {
        Request::Clean { text } => serde_json::to_vec(&clean(&text)),
        Request::ParseLrc { content } => serde_json::to_vec(&parse_lrc(&content)),
        Request::ParsePlain { content } => serde_json::to_vec(&parse_plain(&content)),
        Request::Align {
            lines,
            source,
            track,
        } => serde_json::to_vec(&align(lines, source, track)),
        Request::Chords { lines, tab } => serde_json::to_vec(&match_chords(lines, &tab)),
        Request::VersionPenalty { name } => serde_json::to_vec(&version_penalty(&name)),
        Request::TitleScore { candidate, target } => {
            serde_json::to_vec(&title_score(&candidate, &target))
        }
        Request::Score {
            candidate,
            title,
            artist,
            duration,
        } => serde_json::to_vec(&score(candidate, &title, &artist, duration)),
    }
    .ok()
}
