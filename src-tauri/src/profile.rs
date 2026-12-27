use rusty_leveldb::{LdbIterator, Options, DB};
use std::{collections::BTreeMap, fs, io, path::Path};
use tauri::{webview::PageLoadEvent, WebviewWindowBuilder};

const FILE_ORIGIN: &[u8] = b"_file://\0";
const MAX_SNAPSHOT_BYTES: u64 = 32 * 1024 * 1024;
const MIGRATED: &str = "legacy-preferences-v1";
// Persisted ASCII key from the first migration, recognized on disk and in localStorage.
const FIRST_MIGRATION_KEY: &str = "\x65\x6c\x65\x63\x74\x72\x6f\x6e-storage-v1";

fn preferences_migrated(profile: &Path) -> bool {
    [MIGRATED, FIRST_MIGRATION_KEY]
        .iter()
        .any(|key| profile.join(key).is_file())
}

pub fn restore_preferences<'a>(
    builder: WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle>,
    profile: &Path,
    legacy: &Path,
) -> WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle> {
    if cfg!(dev) || preferences_migrated(profile) {
        return builder;
    }
    let marker = profile.join(MIGRATED);
    let preferences = match preferences(&legacy.join("Local Storage").join("leveldb")) {
        Ok(values) if !values.is_empty() => values,
        Ok(_) => return builder,
        Err(_) => {
            eprintln!("Unable to read the old player settings. The profile was left intact.");
            return builder;
        }
    };
    let serialized = serde_json::to_string(&preferences).expect("serialize string preferences");
    builder
        .initialization_script(format!(
            r#"(() => {{
                if (window !== window.top || !['http://tauri.localhost', 'tauri://localhost'].includes(location.protocol + '//' + location.host)) return;
                if (localStorage.getItem('{MIGRATED}') === '1') return;
                if (localStorage.getItem('{FIRST_MIGRATION_KEY}') === '1') {{
                    localStorage.setItem('{MIGRATED}', '1');
                    return;
                }}
                for (const [key, value] of Object.entries({serialized})) {{
                    if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
                }}
                localStorage.setItem('{MIGRATED}', '1');
            }})();"#,
        ))
        .on_page_load(move |window, event| {
            if event.event() != PageLoadEvent::Finished || marker.is_file() {
                return;
            }
            let marker = marker.clone();
            let _ = window.eval_with_callback(
                format!("localStorage.getItem('{MIGRATED}') === '1'"),
                move |migrated| {
                    if migrated == "true" {
                        let _ = fs::write(&marker, b"1\n");
                    }
                },
            );
        })
}

fn preferences(leveldb: &Path) -> io::Result<BTreeMap<String, String>> {
    if !leveldb.join("CURRENT").is_file() {
        return Ok(BTreeMap::new());
    }
    // LevelDB recovery can write a log or replace a manifest. Only open a disposable copy.
    let snapshot = tempfile::tempdir()?;
    let mut size = 0;
    for entry in fs::read_dir(leveldb)? {
        let entry = entry?;
        let name = entry.file_name();
        if !entry.file_type()?.is_file() || !name.to_str().is_some_and(database_file) {
            continue;
        }
        size += entry.metadata()?.len();
        if size > MAX_SNAPSHOT_BYTES {
            return Err(io::Error::other("Legacy settings exceed the size limit"));
        }
        fs::copy(entry.path(), snapshot.path().join(name))?;
    }
    let mut db = DB::open(
        snapshot.path(),
        Options {
            create_if_missing: false,
            paranoid_checks: true,
            ..Options::default()
        },
    )
    .map_err(io::Error::other)?;
    let mut iter = db.new_iter().map_err(io::Error::other)?;
    let mut result = BTreeMap::new();
    while let Some((key, value)) = iter.next() {
        let Some(key) = key.strip_prefix(FILE_ORIGIN).and_then(chromium_string) else {
            continue;
        };
        if (key.starts_with("soso_") || key.starts_with("soso:")) && key != "soso_youtube_api_key" {
            if let Some(value) = chromium_string(&value) {
                result.insert(key, value);
            }
        }
    }
    Ok(result)
}

fn database_file(name: &str) -> bool {
    let digits = |number: &str| !number.is_empty() && number.bytes().all(|n| n.is_ascii_digit());
    name == "CURRENT"
        || name.strip_prefix("MANIFEST-").is_some_and(digits)
        || name.rsplit_once('.').is_some_and(|(number, extension)| {
            digits(number) && matches!(extension, "log" | "ldb" | "sst")
        })
}

fn chromium_string(data: &[u8]) -> Option<String> {
    match data.split_first()? {
        (1, latin1) => Some(latin1.iter().copied().map(char::from).collect()),
        (0, utf16) if utf16.len() % 2 == 0 => {
            let characters: Vec<_> = utf16
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            String::from_utf16(&characters).ok()
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_both_profile_migration_markers() {
        let profile = tempfile::tempdir().unwrap();
        assert!(!preferences_migrated(profile.path()));
        let first = profile.path().join(FIRST_MIGRATION_KEY);
        fs::write(&first, b"1\n").unwrap();
        assert!(preferences_migrated(profile.path()));
        fs::remove_file(first).unwrap();
        fs::write(profile.path().join(MIGRATED), b"1\n").unwrap();
        assert!(preferences_migrated(profile.path()));
    }

    #[test]
    fn reads_only_application_preferences_and_preserves_cyrillic() {
        let folder = tempfile::tempdir().unwrap();
        let mut db = DB::open(folder.path(), Options::default()).unwrap();
        let mut name = vec![0];
        name.extend("Комната 🎵".encode_utf16().flat_map(u16::to_le_bytes));
        db.put(b"_file://\0\x01soso_room_name", &name).unwrap();
        db.put(b"_file://\0\x01soso_youtube_api_key", b"\x01test-key")
            .unwrap();
        db.put(b"_https://site.test\0\x01soso_room_name", b"\x01elsewhere")
            .unwrap();
        db.put(b"_file://\0\x01soso_theme", b"\x01dark").unwrap();
        db.put(b"_file://\0\x01soso:wave-source:v1", b"\x01youtube")
            .unwrap();
        db.close().unwrap();
        let original_manifest = fs::read(folder.path().join("CURRENT")).unwrap();
        let entries = preferences(folder.path()).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries["soso_room_name"], "Комната 🎵");
        assert_eq!(entries["soso_theme"], "dark");
        assert_eq!(entries["soso:wave-source:v1"], "youtube");
        assert_eq!(
            fs::read(folder.path().join("CURRENT")).unwrap(),
            original_manifest
        );
    }
}
