use crate::lyrics::{Cue, Line};
use regex::Regex;
use serde::Serialize;
use std::sync::LazyLock;

#[derive(Debug, Serialize)]
pub struct Word {
    pub word: String,
    pub start: f64,
    pub end: f64,
}

impl Word {
    pub fn fill(&self, elapsed: f64) -> f64 {
        if elapsed >= self.end {
            1.0
        } else if elapsed <= self.start {
            0.0
        } else {
            (elapsed - self.start) / (self.end - self.start)
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub time: f64,
    pub right: bool,
    pub text: String,
    pub is_instrumental_break: bool,
    pub words: Vec<Word>,
}

fn syllables(word: &str) -> f64 {
    static VOWELS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("(?i)[аеёиоуыэюя]|[aeiouy]+").unwrap());
    let count = VOWELS.find_iter(word).count();
    if count > 0 {
        count as f64
    } else if word.chars().any(char::is_alphanumeric) {
        1.0
    } else {
        0.15
    }
}
fn length(text: &str) -> f64 {
    text.split_whitespace().map(syllables).sum()
}

// LRC offsets index the original text in UTF-16. Convert once, preserving
// boundaries inside a word and ignoring malformed/non-monotone markers.
fn anchors(text: &str, cues: &[Cue], prefix: usize, limit: f64) -> Vec<(usize, f64)> {
    let mut result = Vec::new();
    let mut cursor = text.char_indices().peekable();
    let mut index = prefix;
    for cue in cues {
        if cue.index < index || cue.offset < 0. || cue.offset > limit {
            continue;
        }
        while index < cue.index {
            let Some((_, ch)) = cursor.next() else { break };
            index += ch.len_utf16();
        }
        let byte = cursor.peek().map_or(text.len(), |pair| pair.0);
        if index != cue.index
            || result
                .last()
                .is_some_and(|&(i, t)| byte <= i || cue.offset <= t)
        {
            continue;
        }
        result.push((byte, cue.offset));
    }
    if result.first().map(|p| p.0) != Some(0) {
        result.insert(0, (0, 0.));
    }
    result
}

fn segments(line: &Line, text: &str, next: f64, cadence: f64) -> Vec<Word> {
    let limit = (line.timing.end_time.unwrap_or(next).min(next) - line.timing.time).max(0.);
    let prefix = line.text[..line.text.len() - text.len()]
        .encode_utf16()
        .count();
    let mut marks = anchors(text, &line.cues, prefix, limit);
    let &(index, start) = marks.last().unwrap();
    if index < text.len() {
        let span = limit - start;
        let rest = ((span - 1.) * 0.25).clamp(0., 0.5);
        let estimate = (length(&text[index..]) * cadence).max(0.55);
        let end = if line.timing.end_time.is_some() {
            limit
        } else {
            start + (span - rest).min(estimate)
        };
        marks.push((text.len(), end));
    }
    let mut words = Vec::new();
    for pair in marks.windows(2) {
        let ((begin, start), (end, stop)) = (pair[0], pair[1]);
        let chunk = &text[begin..end];
        let parts: Vec<_> = chunk
            .split_inclusive(char::is_whitespace)
            .map(|w| (w, syllables(w)))
            .collect();
        let total: f64 = parts.iter().map(|p| p.1).sum();
        let mut elapsed = start;
        let mut used = 0.;
        for (word, weight) in parts {
            used += weight;
            let until = start + (stop - start) * (used / total);
            words.push(Word {
                word: word.to_owned(),
                start: elapsed,
                end: until,
            });
            elapsed = until;
        }
    }
    words
}

pub fn timeline(lines: &[Line]) -> Vec<Row> {
    static SINGER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(M|F|D|V1|V2|М|Ж|Вместе):\s*").unwrap());
    let mut right = false;
    let mut rows = Vec::new();
    let mut rates = Vec::new();
    let mut sources = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        let time = line.timing.time;
        let pause = if i == 0 {
            (time > 7.).then_some(0.)
        } else {
            let prev = &lines[i - 1].timing;
            prev.end_time.filter(|t| *t > prev.time && *t < time)
        };
        if let Some(time) = pause {
            rows.push(Row {
                time,
                right: false,
                text: "• • •".into(),
                is_instrumental_break: true,
                words: vec![],
            });
            rates.push(0.);
        }
        let mut text = line.text.as_str();
        if let Some(c) = SINGER.captures(text) {
            right = matches!(c[1].to_uppercase().as_str(), "F" | "V2" | "Ж");
            text = &text[c[0].len()..];
        }
        let next = lines.get(i + 1).map_or(f64::INFINITY, |l| l.timing.time);
        let duration = line.timing.end_time.unwrap_or(next) - time;
        let count = length(text);
        rates.push(if duration.is_finite() && duration > 0. && count >= 3. {
            duration / count
        } else {
            0.
        });
        sources.push((rows.len(), line, next));
        rows.push(Row {
            time,
            right,
            text: text.into(),
            is_instrumental_break: false,
            words: vec![],
        });
    }
    for (i, line, next) in sources {
        if rows[i].time < 0. {
            continue;
        }
        let mut local: Vec<_> = rates[i.saturating_sub(3)..rates.len().min(i + 4)]
            .iter()
            .copied()
            .filter(|v| *v > 0.)
            .collect();
        local.sort_by(f64::total_cmp);
        let cadence = local
            .get(local.len().saturating_sub(1) / 2)
            .copied()
            .unwrap_or(0.34)
            .clamp(0.12, 0.4);
        rows[i].words = segments(line, &rows[i].text, next, cadence);
    }
    rows
}

pub fn active(rows: &[Row], time: f64) -> Option<usize> {
    rows.partition_point(|r| r.time <= time)
        .checked_sub(1)
        .filter(|i| rows[*i].time >= 0.)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lyrics::{parse_lrc, parse_plain};
    #[test]
    fn exact_syllables_and_duets() {
        let rows=timeline(&parse_lrc("[offset:+250]\n[00:10][00:20]F: <00:10>🎵 <00:10.4>ве<00:11>сна<00:12>\n[00:30]D: Both"));
        assert!(rows[0].is_instrumental_break);
        for row in &rows[1..3] {
            assert!(row.right);
            assert_eq!(row.text, "🎵 весна");
            assert_eq!(row.words[1].word, "ве");
            assert!((row.words[1].start - 0.4).abs() < 1e-8);
            assert_eq!(row.words[2].end, 2.);
            assert_eq!(row.words[2].fill(1.5), 0.5);
        }
        assert!(!rows[3].right);
        assert_eq!(active(&rows, 20.25), Some(2));
        assert_eq!(active(&rows, 10.25), Some(1));
        assert_eq!(active(&timeline(&parse_plain("hello")), 42.), None);
    }
    #[test]
    fn no_invented_breaks_and_no_stretched_words() {
        let rows=timeline(&parse_lrc("[00:00]Scream it out again\n[00:01.2]Scream it out again\n[00:02.4]Scream it out again\n[00:09.6]Стой!\n[00:10.8]Long line\n[00:13]\n[00:18]End"));
        assert_eq!(rows.len(), 7);
        assert!(rows[5].is_instrumental_break);
        assert_eq!(rows[5].time, 13.);
        assert!((rows[2].words.last().unwrap().end - 1.2).abs() < 0.01);
        assert!(rows[2].words[0].end < 0.3);
        assert!(rows[3].words[0].end < 0.7);
        assert_eq!(rows[4].words.last().unwrap().end, 2.2_f64.min(13. - 10.8));
    }
}
