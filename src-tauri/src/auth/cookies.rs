use serde::Serialize;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{webview::Cookie, Url, WebviewWindow};

pub const ACCOUNT_URL: &str = "https://www.youtube.com/";
pub const MAX_EXPORT_BYTES: usize = 256 * 1024;
const MAX_COOKIES: usize = 512;

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountCookie {
    name: String,
    value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    expiration_date: Option<i64>,
}

pub fn for_playback(window: &WebviewWindow) -> tauri::Result<Vec<AccountCookie>> {
    let mut result: Vec<_> = window
        .cookies_for_url(Url::parse(ACCOUNT_URL).unwrap())?
        .into_iter()
        .filter(|item| valid_name(item.name()) && valid_value(item.value()))
        .take(MAX_COOKIES)
        .map(|cookie| AccountCookie {
            name: cookie.name().to_owned(),
            value: cookie.value().to_owned(),
            expiration_date: cookie
                .expires_datetime()
                .map(|expiration| expiration.unix_timestamp()),
        })
        .collect();
    result.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(result)
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn valid_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 8192
        && !value
            .bytes()
            .any(|byte| matches!(byte, b';' | b'\r' | b'\n' | b'\0'))
}

fn youtube_domain(domain: &str) -> bool {
    let host = domain.trim_start_matches('.');
    (host == "youtube.com" || host.ends_with(".youtube.com"))
        && Url::parse(&format!("https://{host}/"))
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .as_deref()
            == Some(host)
}

pub fn parse(input: &str) -> Result<Vec<Cookie<'static>>, String> {
    if input.len() > MAX_EXPORT_BYTES {
        return Err(
            "Файл сессии слишком большой. Экспортируйте cookies только для YouTube.".into(),
        );
    }
    let input = input.trim_start_matches('\u{feff}').trim();
    let rows = if input.starts_with(['[', '{']) {
        let value: Value =
            serde_json::from_str(input).map_err(|_| "Не удалось прочитать JSON сессии YouTube.")?;
        value
            .as_array()
            .cloned()
            .or_else(|| value["cookies"].as_array().cloned())
            .ok_or("В файле нет списка cookies.")?
    } else {
        let mut rows = Vec::new();
        for line in input.lines() {
            let http_only = line.starts_with("#HttpOnly_");
            let line = if http_only {
                line.trim_start_matches("#HttpOnly_")
            } else {
                line
            };
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let fields: Vec<_> = line.split('\t').collect();
            if fields.len() != 7 {
                return Err("Нужен экспорт cookies в формате Netscape (.txt) или JSON.".into());
            }
            let expiration = fields[4]
                .parse::<f64>()
                .ok()
                .filter(|value| value.is_finite())
                .ok_or("Некорректный срок сессии YouTube.")?;
            rows.push(json!({"domain":fields[0],"hostOnly":fields[1]=="FALSE","path":fields[2],
                "secure":fields[3]=="TRUE","expirationDate":expiration,"name":fields[5],"value":fields[6],"httpOnly":http_only}));
        }
        rows
    };
    if rows.len() > MAX_COOKIES {
        return Err("Слишком много cookies. Экспортируйте сессию только для YouTube.".into());
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64();
    let mut result = Vec::new();
    let mut root_names = Vec::new();
    for row in rows {
        let domain = row["domain"]
            .as_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !youtube_domain(&domain) {
            continue;
        }
        let name = row["name"]
            .as_str()
            .filter(|name| valid_name(name))
            .ok_or("В файле есть некорректные cookies YouTube.")?;
        let value = row["value"]
            .as_str()
            .filter(|value| valid_value(value))
            .ok_or("В файле есть некорректные cookies YouTube.")?;
        let expires = row
            .get("expirationDate")
            .or_else(|| row.get("expires"))
            .map(|value| {
                value
                    .as_f64()
                    .filter(|value| *value >= 0.0)
                    .ok_or("Некорректный срок сессии YouTube.")
            })
            .transpose()?;
        if expires.is_some_and(|value| value > 0.0 && value <= now) {
            continue;
        }
        let path = row["path"].as_str().unwrap_or("/");
        if !path.starts_with('/')
            || path
                .bytes()
                .any(|byte| matches!(byte, b'\r' | b'\n' | b'\0'))
        {
            return Err("Некорректный путь cookies YouTube.".into());
        }
        let host_only = row["hostOnly"].as_bool().unwrap_or(false);
        let host = domain.trim_start_matches('.');
        if path == "/" && (host == "www.youtube.com" || (!host_only && host == "youtube.com")) {
            root_names.push(name.to_owned());
        }
        let scope = if host_only {
            host.to_owned()
        } else {
            format!(".{host}")
        };
        let mut cookie = Cookie::build((name.to_owned(), value.to_owned()))
            .domain(scope)
            .path(path.to_owned())
            .http_only(row["httpOnly"].as_bool().unwrap_or(false))
            .secure(row["secure"] != false);
        if let Some(expires) = expires.filter(|value| *value > 0.0) {
            let expires = time::OffsetDateTime::from_unix_timestamp(expires as i64)
                .map_err(|_| "Некорректный срок сессии YouTube.")?;
            cookie = cookie.expires(expires);
        }
        result.push(cookie.build());
    }
    let has_any = |names: &[&str]| root_names.iter().any(|name| names.contains(&name.as_str()));
    if !has_any(&["SAPISID", "__Secure-3PAPISID", "__Secure-1PAPISID"])
        || !has_any(&["SID", "__Secure-3PSID", "__Secure-1PSID"])
    {
        return Err("В файле нет действующей авторизации YouTube. Войдите в YouTube и экспортируйте сессию заново.".into());
    }
    Ok(result)
}

pub fn replace(window: &WebviewWindow, list: &[Cookie<'_>]) -> tauri::Result<()> {
    let previous = window.cookies()?;
    for old in &previous {
        if let Err(error) = window.delete_cookie(old.clone()) {
            for cookie in previous {
                let _ = window.set_cookie(cookie);
            }
            return Err(error);
        }
    }
    for (index, cookie) in list.iter().enumerate() {
        if let Err(error) = window.set_cookie(cookie.clone()) {
            for cookie in &list[..index] {
                let _ = window.delete_cookie(cookie.clone());
            }
            for cookie in previous {
                let _ = window.set_cookie(cookie);
            }
            return Err(error);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_youtube_cookie_exports_and_excludes_other_domains() {
        let text = r#"[{"domain":".youtube.com","name":"SAPISID","value":"synthetic-sid"},
            {"domain":"www.youtube.com","name":"SID","value":"synthetic-login","hostOnly":true},
            {"domain":"notyoutube.com","name":"SECRET","value":"unrelated"}]"#;
        let list = parse(text).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[1].domain(), Some("www.youtube.com"));
        assert!(parse(&text.replace("synthetic-login", "refused;value")).is_err());
        assert!(parse(&text.replace("www.youtube.com", "music.youtube.com")).is_err());
        let netscape = "# Netscape HTTP Cookie File\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tsimulated\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tsimulated";
        assert_eq!(parse(netscape).unwrap()[0].http_only(), Some(true));
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[test]
    fn rejects_partial_invalid_and_expired_sessions() {
        assert!(!youtube_domain("evilyoutube.com"));
        assert!(!youtube_domain("youtube.com.evil.test"));
        assert!(youtube_domain(".music.youtube.com"));
        assert!(parse(&"x".repeat(MAX_EXPORT_BYTES + 1)).is_err());
        for expiry in [serde_json::json!(500), serde_json::json!("tomorrow")] {
            let input = serde_json::json!([{"domain":".youtube.com","name":"SAPISID","value":"synthetic"},{"domain":".youtube.com","name":"SID","value":"synthetic","expirationDate":expiry}]);
            assert!(parse(&input.to_string()).is_err());
        }
    }
}
