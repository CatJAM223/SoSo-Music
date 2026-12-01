use crate::{Cursor, MAX_INPUT};
use regex::{Captures, Regex};
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

macro_rules! rx {
    ($pattern:literal) => {{
        static RE: LazyLock<Regex> = LazyLock::new(|| {
            let pattern: &str = $pattern;
            let pattern = pattern.replace(r"\s", r"[[\p{White_Space}--\x85]\x{FEFF}]");
            let pattern = if pattern.starts_with("(?s)") {
                pattern
            } else {
                pattern.replace(".*", r"[^\n\r\u{2028}\u{2029}]*")
            };
            Regex::new(&pattern).expect("static metadata pattern")
        });
        &*RE
    }};
}

fn whitespace(ch: char) -> bool {
    ch.is_whitespace() && ch != '\u{85}' || ch == '\u{feff}'
}

fn trim(value: &str) -> &str {
    value.trim_matches(whitespace)
}

fn ascii_words(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut separator = false;
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() {
            if separator && !out.is_empty() {
                out.push(' ');
            }
            out.push(byte.to_ascii_lowercase() as char);
            separator = false;
        } else {
            separator = true;
        }
    }
    out
}

fn normalize_artist(value: &str) -> String {
    if value.is_ascii() {
        return ascii_words(value);
    }
    let lower = value.nfkc().collect::<String>().to_lowercase();
    let visible = rx!(r"[\u{200B}-\u{200D}\u{FEFF}]").replace_all(&lower, "");
    rx!(r"[^\p{L}\p{N}]+")
        .replace_all(&visible, " ")
        .trim()
        .to_owned()
}

fn clean_segment(value: &str) -> String {
    if value.is_ascii() {
        return ascii_words(value);
    }
    rx!(r"[^\p{L}\p{N}]+")
        .replace_all(&value.to_lowercase(), " ")
        .trim()
        .to_owned()
}

fn core_title(raw: &str) -> String {
    let mut text = Cow::Borrowed(raw);
    loop {
        let stripped = rx!(r"[(\[{]([^)\]}]*)[)\]}]").replace_all(&text, |m: &Captures<'_>| {
            let cleaned = clean_segment(&m[1]);
            if cleaned.is_empty()
                || rx!(r"(?:^| )(?:feat|ft|featuring|prod|produced|official|video|audio|lyric|lyrics|text|hd|hq|4k|remaster|remastered|version|edit|edition|deluxe|radio|single|visualizer|performance|mv|pv|премьера|перевод|озвучка)(?: |$)").is_match(&cleaned)
            {
                " ".to_owned()
            } else {
                m[0].to_owned()
            }
        });
        if stripped == text {
            break;
        }
        text = Cow::Owned(stripped.into_owned());
    }
    clean_segment(&rx!(r"(?i)\s[-–—|]\s*(?:official|video|audio|lyrics?|visualizer|hd|hq|4k|remaster(?-u:\w)*|premiere|премьера).*$").replace(&text, ""))
}

fn tokens(title: &str) -> Vec<String> {
    title
        .split(' ')
        .filter(|word| {
            !word.is_empty()
                && (word.encode_utf16().count() >= 2 || word.bytes().all(|b| b.is_ascii_digit()))
        })
        .map(str::to_owned)
        .collect()
}

fn variants(tokens: &[String]) -> Vec<String> {
    const VARIANTS: &[&str] = &[
        "remix",
        "bootleg",
        "flip",
        "slowed",
        "sped",
        "speed",
        "speedup",
        "nightcore",
        "daycore",
        "reverb",
        "live",
        "acoustic",
        "cover",
        "кавер",
        "instrumental",
        "mashup",
        "parody",
        "tribute",
        "extended",
    ];
    let mut seen = HashSet::new();
    tokens
        .iter()
        .filter(|word| VARIANTS.contains(&word.as_str()) && seen.insert(word.as_str()))
        .cloned()
        .collect()
}

fn trim_brackets(value: &str) -> &str {
    trim(value.trim_matches(['(', ')', '[', ']', '{', '}']))
}

fn split_artists(raw: &str) -> Vec<String> {
    let clean = trim(raw);
    if clean.is_empty() {
        return Vec::new();
    }
    if [
        "ac/dc",
        "earth, wind & fire",
        "crosby, stills, nash & young",
        "simon & garfunkel",
        "hall & oates",
        "blood, sweat & tears",
        "kool & the gang",
        "emerson, lake & palmer",
    ]
    .contains(&clean.to_lowercase().as_str())
    {
        return vec![clean.to_owned()];
    }
    let value = rx!(r"(?i)\s*(?:при\s+уч(?:\.|астии)?|уч\.)\s*").replace_all(clean, " § ");
    // The whitespace after the credit is consumed by the separator, as in the provider credits.
    let value = rx!(r"(?i)(?:^|\s)(?:featuring|feat\.?|ft\.?|with|vs\.?)(?:\s+|$)")
        .replace_all(&value, " § ");
    let value = rx!(r"\s*&\s*").replace_all(&value, " § ");
    let value = rx!(r"\s*/\s*").replace_all(&value, " § ");
    let value = rx!(r"(?i)\s+x\s+").replace_all(&value, " § ");
    let value = rx!(r"\s*,\s*").replace_all(&value, " § ");
    let mut seen = HashSet::new();
    let names: Vec<_> = value
        .split('§')
        .map(trim_brackets)
        .filter(|name| !name.is_empty() && seen.insert(name.to_lowercase()))
        .map(str::to_owned)
        .collect();
    if names.is_empty() {
        vec![clean.to_owned()]
    } else {
        names
    }
}

fn artist_names(raw: &str, title: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |names_to_add: Vec<String>| {
        for name in names_to_add {
            let name = trim_brackets(&name);
            if !name.is_empty() && seen.insert(name.to_lowercase()) {
                names.push(name.to_owned());
            }
        }
    };
    add(split_artists(raw));
    for re in [
        rx!(r"(?i)\((?:feat\.?|ft\.?|featuring|with|vs\.?|при\s+уч(?:\.|астии)?|уч\.)\s+([^)]+)\)"),
        rx!(
            r"(?i)\[(?:feat\.?|ft\.?|featuring|with|vs\.?|при\s+уч(?:\.|астии)?|уч\.)\s+([^\]]+)\]"
        ),
        rx!(
            r"(?i)(?:^|\s+)(?:feat\.?|ft\.?|featuring|with|vs\.?|при\s+уч(?:\.|астии)?|уч\.)\s+([^(\[\-/]+)(?:$|\s+[\(\[-])"
        ),
        rx!(r"(?i)(?:^|[\s(\[])w/\s*([^)\](\[\-/]+)"),
    ] {
        for credit in re.captures_iter(title) {
            add(split_artists(&credit[1]));
        }
    }
    if names.is_empty() {
        names.push(
            if raw.is_empty() {
                "Unknown Artist"
            } else {
                raw
            }
            .to_owned(),
        );
    }
    names
}

fn protect_slashes(artist: &str) -> Cow<'_, str> {
    if !artist.contains('/') {
        return Cow::Borrowed(artist);
    }
    let mut names = String::with_capacity(artist.len());
    let mut previous = None;
    let mut chars = artist.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '/'
            && previous.is_some_and(|c| !whitespace(c))
            && chars.peek().is_some_and(|&c| !whitespace(c))
        {
            names.push('∕');
            previous = None;
        } else {
            names.push(ch);
            previous = Some(ch);
        }
    }
    Cow::Owned(names)
}

fn wave_credits(artist: &str, title: &str) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    artist_names(&protect_slashes(artist), title)
        .into_iter()
        .filter_map(|name| {
            let name = if name.contains('∕') {
                name.replace('∕', "/")
            } else {
                name
            };
            let name = trim(&name);
            let key = normalize_artist(name);
            (!key.is_empty() && key != "unknown artist" && seen.insert(key.clone()))
                .then(|| (name.to_owned(), key))
        })
        .collect()
}

fn wave_names(artist: &str, title: &str) -> Vec<String> {
    wave_credits(artist, title)
        .into_iter()
        .map(|(name, _)| name)
        .collect()
}
fn cover(title: &str) -> bool {
    rx!(r"(?i)(?-u:\b)cover(?-u:\b)|кавер").is_match(title)
}

fn wave_title(raw: &str) -> String {
    let normalized = if raw.is_ascii() {
        Cow::Borrowed(raw)
    } else {
        Cow::Owned(raw.nfkc().collect())
    };
    let text = rx!(r"([\p{L}\p{N}])['’]s(?-u:\b)").replace_all(&normalized, "$1");
    let mut text = text.as_ref();
    if let Some(ending) = rx!(r"\s+\(([^()]+)\)\s*$").captures(text) {
        let base = &text[..ending.get(0).unwrap().start()];
        let base = rx!(r"\s+[-–—|]\s+").split(base).last().unwrap_or("");
        let latin = rx!(r"\p{Script=Latin}");
        let cyrillic = rx!(r"\p{Script=Cyrillic}");
        let alias = &ending[1];
        if (latin.is_match(base)
            && !cyrillic.is_match(base)
            && cyrillic.is_match(alias)
            && !latin.is_match(alias))
            || (cyrillic.is_match(base)
                && !latin.is_match(base)
                && latin.is_match(alias)
                && !cyrillic.is_match(alias))
        {
            text = &text[..ending.get(0).unwrap().start()];
        }
    }
    let text = rx!(r"(?s)[(\[{].*?[)\]}]").replace_all(text, |part: &Captures<'_>| {
        if rx!(r"(?i)remix|bootleg|slowed|sped|speed|nightcore|daycore|reverb|bass\s*boost|alt\s+ver|acoustic|live|cover|кавер|акустик|замедлен|без\s").is_match(&part[0]) {
            " ".to_owned()
        } else {
            part[0].to_owned()
        }
    });
    let text =
        rx!(r"(?i)\s+[-–—|]\s*(?:live|acoustic|cover|кавер|акустик)(?:\s.*)?$").replace(&text, "");
    core_title(&rx!(r"(?i)(?-u:\b)(?:remix|bootleg|slowed|sped[\s-]*up|speed[\s-]*up|speedup|nightcore|daycore|reverb|bass[\s-]*boost(?:ed)?|alt\s+ver(?:sion)?)(?-u:\b).*$").replace(&text, ""))
}

struct Artists {
    keys: HashSet<String>,
    max_words: usize,
}

impl Artists {
    fn new(names: impl Iterator<Item = String>) -> Self {
        let keys: HashSet<_> = names.filter(|key| !key.is_empty()).collect();
        let max_words = keys
            .iter()
            .map(|key| key.split(' ').count())
            .max()
            .unwrap_or(0);
        Self { keys, max_words }
    }

    fn fields<'a>(&self, artist: &'a str, title: &'a str) -> (Cow<'a, str>, &'a str) {
        if self.keys.is_empty()
            || !rx!(r"(?i)(?-u:\b)(?:slowed|sped[\s-]*up|speed[\s-]*up|speedup|nightcore|daycore|remix|bootleg|acoustic|cover|live)(?-u:\b)|кавер|акустик|замедлен").is_match(title)
        {
            return (Cow::Borrowed(artist), title);
        }
        let core = wave_title(title);
        if !self.keys.contains(&core) || core == normalize_artist(artist) {
            return (Cow::Borrowed(artist), title);
        }
        let words = tokens(&wave_title(artist));
        let distinct = words.iter().collect::<HashSet<_>>().len();
        if crate::distinctive_title(
            distinct,
            words.iter().map(|word| word.encode_utf16().count()),
        ) {
            (Cow::Owned(core), artist)
        } else {
            (Cow::Borrowed(artist), title)
        }
    }

    fn credits(&self, artist: &str, title: &str, core: &str) -> Vec<String> {
        let mut keys: Vec<_> = wave_credits(artist, title)
            .into_iter()
            .map(|(_, key)| key)
            .collect();
        if self.keys.is_empty() {
            return keys;
        }
        let core = normalize_artist(core);
        let cleaned = rx!(r"(?i)[(\[][^\[(\])]*(?-u:\b)prod\.?[^)\]]*[)\]]").replace_all(title, "");
        let cleaned = rx!(r"(?i)(?-u:\b)prod\.?\s.*$").replace(&cleaned, "");
        let mut add_title_credits = |text: &str, allow_all: bool, suffix: bool| {
            let words: Vec<_> = text.split(' ').collect();
            for size in 1..=self.max_words.min(words.len() - usize::from(!allow_all)) {
                for slice in [
                    Some(&words[..size]),
                    suffix.then(|| &words[words.len() - size..]),
                ]
                .into_iter()
                .flatten()
                {
                    let key = slice.join(" ");
                    if key != core && self.keys.contains(&key) && rx!(r"\p{L}").is_match(&key) {
                        keys.push(key);
                    }
                }
            }
        };
        if !cover(title) {
            add_title_credits(&normalize_artist(&cleaned), false, false);
            let parts: Vec<_> =
                rx!(r"(?i)\s+[-–—+]\s+|(?:^|\s)(?:(?:feat\.?|ft\.?|featuring|with)\s+|w/\s*)")
                    .split(&cleaned)
                    .collect();
            if parts.len() > 1 {
                for part in parts {
                    add_title_credits(&normalize_artist(part), true, true);
                }
            }
        }
        let artist = normalize_artist(artist);
        let words: Vec<_> = artist.split(' ').collect();
        for start in 0..words.len() {
            for size in 1..=self.max_words.min(words.len() - start) {
                let key = words[start..start + size].join(" ");
                if self.keys.contains(&key) && key.encode_utf16().count() >= 3 {
                    keys.push(key);
                }
            }
        }
        let mut seen = HashSet::new();
        keys.retain(|key| seen.insert(key.clone()));
        keys
    }

    fn daily_credits(&self, artist: &str, title: &str) -> Vec<String> {
        let mut keys: Vec<_> = wave_credits(artist, title)
            .into_iter()
            .map(|(_, key)| key)
            .collect();
        if !cover(title) {
            let parts: Vec<_> = rx!(r"\s+[-–—|]\s+").split(title).collect();
            if parts.len() > 1 {
                for part in parts {
                    for (_, key) in wave_credits(part, "") {
                        if self.keys.contains(&key) && !keys.contains(&key) {
                            keys.push(key);
                        }
                    }
                }
            }
        }
        keys
    }
}

thread_local! {
    static CATALOG: RefCell<Option<(Vec<u8>, Artists)>> = const { RefCell::new(None) };
}

fn write_list(output: &mut Vec<u8>, list: &[String]) {
    output.extend_from_slice(&(list.len() as u32).to_le_bytes());
    for item in list {
        output.extend_from_slice(&(item.len() as u32).to_le_bytes());
        output.extend_from_slice(item.as_bytes());
    }
}

fn run(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut input = Cursor { bytes, offset: 0 };
    let mode = input.word()?;
    let known_count = input.word()? as usize;
    if known_count > 65536 {
        return None;
    }
    let start = input.offset;
    for _ in 0..known_count {
        input.text()?;
    }
    let key = &bytes[start..input.offset];
    if key.is_empty() {
        return run_rows(input, mode, &Artists::new(std::iter::empty()));
    }
    CATALOG.with(|catalog| {
        let mut catalog = catalog.borrow_mut();
        if catalog.as_ref().is_none_or(|(previous, _)| previous != key) {
            let mut names = Cursor {
                bytes: key,
                offset: 0,
            };
            let names = (0..known_count).map(|_| normalize_artist(names.text().unwrap()));
            *catalog = Some((key.to_vec(), Artists::new(names)));
        }
        run_rows(input, mode, &catalog.as_ref()?.1)
    })
}

fn run_rows(mut input: Cursor<'_>, mode: u32, known: &Artists) -> Option<Vec<u8>> {
    let count = input.word()? as usize;
    if count > 4096 {
        return None;
    }
    let mut output = Vec::new();
    for _ in 0..count {
        let artist = input.text()?;
        let title = input.text()?;
        let (names, words) = match mode {
            0 => (vec![normalize_artist(artist)], vec![]),
            1 => (vec![core_title(title)], vec![]),
            2 => (vec![], tokens(&core_title(title))),
            3 | 8 => {
                let daily = (mode == 8).then(|| known.daily_credits(artist, title));
                let (artist, title) = known.fields(artist, title);
                let (credit_artist, credit_title) = known.fields(&artist, title);
                let mut core = wave_title(title);
                let keys = if credit_title == title {
                    known.credits(&credit_artist, credit_title, &core)
                } else {
                    known.credits(&credit_artist, credit_title, &wave_title(credit_title))
                };
                let mut by_length: Vec<_> = keys.iter().collect();
                by_length.sort_by_key(|key| std::cmp::Reverse(key.encode_utf16().count()));
                for key in by_length {
                    let without =
                        trim(&format!(" {core} ").replace(&format!(" {key} "), " ")).to_owned();
                    if !without.is_empty() {
                        core = without;
                    }
                }
                (daily.unwrap_or(keys), tokens(&core_title(&core)))
            }
            4 => {
                let (artist, title) = known.fields(artist, title);
                (known.credits(&artist, title, &wave_title(title)), vec![])
            }
            5 => (wave_names(artist, title), vec![]),
            6 => (split_artists(artist), vec![]),
            7 => (artist_names(artist, title), vec![]),
            _ => return None,
        };
        write_list(&mut output, &names);
        write_list(&mut output, &words);
        write_list(&mut output, &variants(&words));
        if output.len() > MAX_INPUT {
            return None;
        }
    }
    input.finished().then_some(output)
}

#[no_mangle]
pub extern "C" fn song_metadata(length: usize) -> i32 {
    crate::dispatch_packet(length, run)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_credits_and_edition_cleanup() {
        let artists = Artists::new(["slipknot".to_owned(), "sara".to_owned()].into_iter());
        assert_eq!(
            artists.credits(
                "Uploader",
                "Slipknot - Custer [prod. Sara]",
                "slipknot custer"
            ),
            ["uploader", "slipknot"]
        );
        assert_eq!(wave_title("Custer (Замедленная версия)"), "custer");
        assert_eq!(
            wave_names("AC/DC feat. Sara", "Thunderstruck"),
            ["AC/DC", "Sara"]
        );
        assert_eq!(wave_names("A\u{feff}feat. B", ""), ["A", "B"]);
        assert_eq!(wave_names("A\u{85}feat. B", ""), ["A\u{85}feat. B"]);
        assert_eq!(core_title("Custer [Official Audio]"), "custer");
        for separator in ['\r', '\u{2028}', '\u{2029}'] {
            assert_eq!(
                core_title(&format!("Custer - Official audio{separator}Next")),
                "custer official audio next"
            );
        }
    }

    #[test]
    fn rejects_truncated_and_invalid_utf8_packets() {
        for bytes in [vec![0; 8], vec![5, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0xff]] {
            assert!(run(&bytes).is_none());
        }
    }
}
