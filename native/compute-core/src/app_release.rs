//! Decisions about stable desktop releases and their short notes.

fn version(tag: &str) -> Option<([u64; 3], &str)> {
    let value = tag.strip_prefix('v').unwrap_or(tag);
    let mut parts = value.split('.');
    let mut numbers = [0; 3];
    for number in &mut numbers {
        let part = parts.next()?;
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        *number = part.parse().ok()?;
        if *number > 9_007_199_254_740_991 {
            return None;
        }
    }
    parts.next().is_none().then_some((numbers, value))
}

fn heading(line: &str) -> Option<(&str, &str)> {
    let (marks, text) = line.split_once(char::is_whitespace)?;
    (!marks.is_empty() && marks.len() <= 6 && marks.bytes().all(|byte| byte == b'#'))
        .then_some((marks, text.trim()))
}

fn bullet(line: &str) -> Option<&str> {
    let (mark, text) = line.split_once(char::is_whitespace)?;
    matches!(mark, "-" | "*" | "+").then_some(text.trim())
}

fn highlights(body: &str) -> Option<(String, Vec<String>)> {
    let mut lines = body.lines().map(str::trim);
    lines.find(|line| {
        heading(line).is_some_and(|(level, text)| {
            level == "##" && (text == "Главное" || text.eq_ignore_ascii_case("Highlights"))
        })
    })?;
    let mut lines = lines
        .take_while(|line| heading(line).is_none())
        .filter(|line| !line.is_empty());
    let plain = |line: &str, limit| -> String {
        line.replace("**", "").trim().chars().take(limit).collect()
    };
    let first = lines.next()?;
    let summary = plain(bullet(first).unwrap_or(first), 180);
    if summary.is_empty() {
        return None;
    }
    let mut changes = Vec::with_capacity(3);
    for line in lines.filter_map(bullet) {
        let line = plain(line, 220);
        if !line.is_empty() && !changes.contains(&line) {
            changes.push(line);
            if changes.len() == 3 {
                break;
            }
        }
    }
    Some((summary, changes))
}

pub enum Release<'a> {
    Invalid,
    Unstable,
    Current(&'a str),
    Available(&'a str, Option<(String, Vec<String>)>),
}

pub fn assess<'a>(unstable: bool, current: &str, tag: &'a str, body: &str) -> Release<'a> {
    if unstable {
        return Release::Unstable;
    }
    let Some(((current, _), (release, name))) = version(current).zip(version(tag)) else {
        return Release::Invalid;
    };
    if release > current {
        Release::Available(name, highlights(body))
    } else {
        Release::Current(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_validates_versions_and_respects_stability() {
        assert!(matches!(
            assess(false, "3.9.0", "v3.10.0", ""),
            Release::Available("3.10.0", None)
        ));
        for tag in ["3.0.0", "2.9.6"] {
            assert!(
                matches!(assess(false, "3.0.0", tag, ""), Release::Current(name) if name == tag)
            );
        }
        for tag in ["v3.1.0-beta", "3.0.0/../../evil", "9007199254740992.1.0"] {
            assert!(matches!(assess(false, "3.0.0", tag, ""), Release::Invalid));
        }
        assert!(matches!(
            assess(true, "3.0.0", "v3.1.0", ""),
            Release::Unstable
        ));
    }

    #[test]
    fn reads_only_the_release_summary_and_three_distinct_changes() {
        let text = "# Release\r\n## Главное\r\n\r\nРеже повторяются песни.\r\n- **Первое**\n- Первое\n- Второе\n- Третье\n- Четвёртое\n## Детали\n- Другое";
        let (summary, changes) = highlights(text).unwrap();
        assert_eq!(summary, "Реже повторяются песни.");
        assert_eq!(changes, ["Первое", "Второе", "Третье"]);
        assert_eq!(highlights("## Главное\n## Другой раздел\nТекст"), None);
        assert_eq!(highlights("## Other\n- Something"), None);
        assert_eq!(highlights("## Highlights\nNext").unwrap().0, "Next");
    }
}
/// Bound the retry delay and respect the server's Retry-After value.
pub fn app_update_backoff(failures: u32, interval: f64, retry_after: f64) -> f64 {
    let delay = (interval * f64::from(1u32 << failures.min(4))).min(900_000.0);
    delay.max(retry_after)
}
