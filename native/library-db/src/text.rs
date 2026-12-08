use encoding_rs::WINDOWS_1251;
use regex::Regex;
use std::sync::LazyLock;

static HEX_ENTITY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"&#x([0-9a-fA-F]+);").unwrap());
static DEC_ENTITY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"&#([0-9]+);").unwrap());

fn decode_numeric(value: &str, pattern: &Regex, radix: u16) -> String {
    let mut result = Vec::new();
    let mut start = 0;
    for fields in pattern.captures_iter(value) {
        let entity = fields.get(0).expect("full entity match");
        result.extend(value[start..entity.start()].encode_utf16());
        let code = fields[1].chars().fold(0u16, |total, digit| {
            total
                .wrapping_mul(radix)
                .wrapping_add(digit.to_digit(radix.into()).unwrap() as u16)
        });
        result.push(code);
        start = entity.end();
    }
    result.extend(value[start..].encode_utf16());
    String::from_utf16_lossy(&result)
}

fn decode_entities(value: &str) -> String {
    if !value.contains('&') {
        return value.to_owned();
    }
    let named = value
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&#039;", "'");
    decode_numeric(&decode_numeric(&named, &HEX_ENTITY, 16), &DEC_ENTITY, 10)
}

fn cyrillic(character: char) -> bool {
    matches!(character, 'а'..='я' | 'А'..='Я' | 'ё' | 'Ё')
}

fn consecutive_cyrillic(value: &str) -> bool {
    let mut previous = false;
    for character in value.chars() {
        let current = cyrillic(character);
        if current && previous {
            return true;
        }
        previous = current;
    }
    false
}

fn looks_damaged(value: &str) -> bool {
    if value.chars().any(cyrillic) {
        let mut bytes = value.chars();
        let mut previous = bytes.next();
        for character in bytes {
            if matches!(previous, Some('Ð' | 'Ñ')) && ('\u{80}'..='\u{bf}').contains(&character) {
                return true;
            }
            previous = Some(character);
        }
        return false;
    }
    let high = value
        .chars()
        .filter(|character| ('\u{c0}'..='\u{ff}').contains(character))
        .count();
    high >= 2 && high > value.bytes().filter(u8::is_ascii_alphabetic).count()
}

pub(super) fn canonical_playlist(value: &str) -> String {
    let decoded = decode_entities(value);
    let trimmed =
        decoded.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    let cleaned = decode_entities(trimmed).replace('\u{fffd}', "");
    if !looks_damaged(&cleaned) {
        return cleaned;
    }
    let bytes: Vec<_> = cleaned.encode_utf16().map(|value| value as u8).collect();
    let utf8 = String::from_utf8_lossy(&bytes);
    let utf8 = utf8.strip_prefix('\u{feff}').unwrap_or(&utf8);
    if consecutive_cyrillic(utf8) {
        return decode_entities(utf8);
    }
    let (cp1251, _, _) = WINDOWS_1251.decode(&bytes);
    if consecutive_cyrillic(&cp1251) {
        return decode_entities(&cp1251);
    }
    cleaned
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_legacy_titles_used_by_playlist_search() {
        assert_eq!(
            canonical_playlist("  &amp;#1040;льбом &amp; &#x42;  "),
            "Альбом & B"
        );
        assert_eq!(canonical_playlist("Ïðèâåò"), "Привет");
        assert_eq!(canonical_playlist("Музыка 🎵"), "Музыка 🎵");
    }
}
