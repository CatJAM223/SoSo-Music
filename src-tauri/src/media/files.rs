use axum::{
    body::Body,
    http::{header, HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
};
use tokio_util::io::ReaderStream;
use uuid::Uuid;

pub const WALLPAPER_EXTENSIONS: &[&str] = &[
    "mp4", "webm", "ogv", "m4v", "mov", "gif", "png", "jpg", "jpeg", "webp",
];
const AUDIO_EXTENSIONS: &[&str] = &["mp4", "mp3", "webm", "ogg", "aac", "flac", "wav", "bin"];
const COVER_EXTENSIONS: &[&str] = &["png", "jpg", "webp", "gif"];

pub struct LocalFiles {
    grant_record: PathBuf,
    pub offline: PathBuf,
    pub offline_covers: PathBuf,
    pub temporary: PathBuf,
    grant: Mutex<Option<WallpaperGrant>>,
}

// Keep reading grants written by the previous desktop shell.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WallpaperGrant {
    version: u8,
    id: String,
    file_path: PathBuf,
}

impl LocalFiles {
    pub fn new(profile: &Path) -> Self {
        let grant_record = profile.join("wallpaper-access.json");
        let grant = fs::read(&grant_record)
            .ok()
            .filter(|data| data.len() <= 65536)
            .and_then(|data| serde_json::from_slice::<WallpaperGrant>(&data).ok())
            .filter(|grant| {
                grant.version == 1
                    && valid_token(&grant.id)
                    && grant.file_path.is_absolute()
                    && extension_allowed(&grant.file_path, WALLPAPER_EXTENSIONS)
            });
        Self {
            grant_record,
            offline: profile.join("offline-audio"),
            offline_covers: profile.join("offline-covers"),
            temporary: profile.join("temporary-audio"),
            grant: Mutex::new(grant),
        }
    }

    pub fn select_wallpaper(&self, path: &Path) -> io::Result<Value> {
        let path = dunce::canonicalize(path)?;
        if !path.is_file() || !extension_allowed(&path, WALLPAPER_EXTENSIONS) {
            return Err(io::Error::other("Select a supported image or video file"));
        }
        let filename = path
            .file_name()
            .and_then(|part| part.to_str())
            .ok_or_else(|| io::Error::other("Invalid wallpaper filename"))?
            .to_owned();
        let grant = WallpaperGrant {
            version: 1,
            id: Uuid::new_v4().to_string(),
            file_path: path,
        };
        let mut current = self
            .grant
            .lock()
            .map_err(|_| io::Error::other("Wallpaper configuration unavailable"))?;
        let scratch = self
            .grant_record
            .with_extension(format!("{}.tmp", grant.id));
        let save = (|| {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&scratch)?;
            file.write_all(&serde_json::to_vec(&grant)?)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&scratch, &self.grant_record)
        })();
        if save.is_err() {
            let _ = fs::remove_file(scratch);
        }
        save?;
        let encoded = encode_component(&filename);
        let url = format!("media://local/{}/{encoded}", grant.id);
        *current = Some(grant);
        Ok(json!({ "success": true, "filePath": url, "fileName": filename }))
    }

    fn wallpaper(&self, entry: &str) -> Option<PathBuf> {
        let (id, name) = entry.split_once('/')?;
        let name = percent_decode_str(name).decode_utf8().ok()?;
        let current = self.grant.lock().ok()?;
        let grant = current.as_ref()?;
        if id != grant.id || grant.file_path.file_name()?.to_str()? != name {
            return None;
        }
        let expected = dunce::simplified(&grant.file_path);
        let resolved = dunce::canonicalize(expected).ok()?;
        (resolved == expected && resolved.is_file()).then_some(resolved)
    }

    pub fn audio_path(&self, id: &str) -> Option<PathBuf> {
        valid_audio_id(id).then(|| self.offline.join(id))
    }

    pub fn existing_audio(&self, id: &str) -> Option<PathBuf> {
        contained_file(&self.offline, self.audio_path(id)?, id)
    }

    pub fn cover_path(&self, id: &str) -> Option<PathBuf> {
        valid_file_id(id, COVER_EXTENSIONS).then(|| self.offline_covers.join(id))
    }

    pub fn existing_cover(&self, id: &str) -> Option<PathBuf> {
        contained_file(&self.offline_covers, self.cover_path(id)?, id)
    }

    pub fn existing_temporary(&self, id: &str) -> Option<PathBuf> {
        (temporary_file_id(id) && !id.ends_with(".part")).then_some(())?;
        contained_file(&self.temporary, self.temporary.join(id), id)
    }

    pub async fn serve(&self, uri: &str, method: &Method, headers: &HeaderMap) -> Response {
        let file = uri
            .strip_prefix("/file/local/")
            .and_then(|grant| self.wallpaper(grant))
            .or_else(|| {
                uri.strip_prefix("/file/offline/")
                    .and_then(|id| self.existing_audio(id))
            })
            .or_else(|| {
                uri.strip_prefix("/file/offline-cover/")
                    .and_then(|id| self.existing_cover(id))
            })
            .or_else(|| {
                uri.strip_prefix("/file/temporary/")
                    .and_then(|id| self.existing_temporary(id))
            });
        let Some(file) = file else {
            return StatusCode::NOT_FOUND.into_response();
        };
        read_file(&file, method, headers)
            .await
            .unwrap_or_else(|_| StatusCode::NOT_FOUND.into_response())
    }
}

pub fn temporary_file_id(id: &str) -> bool {
    id.split_once('.').is_some_and(|(stem, extension)| {
        uuid::Uuid::parse_str(stem).is_ok()
            && (extension == "part" || AUDIO_EXTENSIONS.contains(&extension))
    })
}

fn contained_file(directory: &Path, file: PathBuf, id: &str) -> Option<PathBuf> {
    let expected = dunce::canonicalize(directory).ok()?.join(id);
    let resolved = dunce::canonicalize(file).ok()?;
    (resolved == expected && resolved.is_file()).then_some(resolved)
}

fn valid_token(id: &str) -> bool {
    id.len() == 36
        && Uuid::parse_str(id).is_ok()
        && id
            .bytes()
            .all(|value| matches!(value, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

fn valid_audio_id(id: &str) -> bool {
    valid_file_id(id, AUDIO_EXTENSIONS)
}

fn valid_file_id(id: &str, extensions: &[&str]) -> bool {
    id.split_once('.')
        .is_some_and(|(token, extension)| valid_token(token) && extensions.contains(&extension))
}

fn extension_allowed(path: &Path, allowed: &[&str]) -> bool {
    path.extension()
        .and_then(|part| part.to_str())
        .is_some_and(|part| {
            allowed
                .iter()
                .any(|extension| part.eq_ignore_ascii_case(extension))
        })
}

fn encode_component(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut result = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            result.push(byte as char);
        } else {
            result.push('%');
            result.push(HEX[(byte >> 4) as usize] as char);
            result.push(HEX[(byte & 15) as usize] as char);
        }
    }
    result
}

fn range(value: &str, size: u64) -> Option<(u64, u64)> {
    let (left, right) = value.strip_prefix("bytes=")?.split_once('-')?;
    let parse = |text: &str| {
        text.bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| text.parse::<u64>().ok())
            .flatten()
    };
    let last = size.checked_sub(1)?;
    if left.is_empty() {
        let count = parse(right)?;
        return (count > 0).then_some((size.saturating_sub(count), last));
    }
    let start = parse(left)?;
    let end = if right.is_empty() {
        last
    } else {
        parse(right)?.min(last)
    };
    (start <= end).then_some((start, end))
}

async fn read_file(path: &Path, method: &Method, headers: &HeaderMap) -> io::Result<Response> {
    let mut file = File::open(path).await?;
    let info = file.metadata().await?;
    if !info.is_file() {
        return Ok(StatusCode::NOT_FOUND.into_response());
    }
    let size = info.len();
    let mime = match path
        .extension()
        .and_then(|part| part.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "mp3" => "audio/mpeg",
        "aac" => "audio/aac",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "bin" => "application/octet-stream",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mov" => "video/quicktime",
        "gif" => "image/gif",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        _ => return Ok(StatusCode::NOT_FOUND.into_response()),
    };
    let builder = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes");
    let requested = (method == Method::GET)
        .then(|| headers.get(header::RANGE))
        .flatten();
    let (builder, length) = if let Some(value) = requested {
        let Some((start, end)) = value.to_str().ok().and_then(|value| range(value, size)) else {
            return builder
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .map_err(io::Error::other);
        };
        file.seek(std::io::SeekFrom::Start(start)).await?;
        (
            builder
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}")),
            end - start + 1,
        )
    } else {
        (builder, size)
    };
    let body = if method == Method::HEAD || length == 0 {
        Body::empty()
    } else {
        Body::from_stream(ReaderStream::new(file.take(length)))
    };
    builder
        .header(header::CONTENT_LENGTH, length)
        .body(body)
        .map_err(io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn temporary_audio_serves_exact_ranges_without_exposing_partial_downloads() {
        let profile = tempfile::tempdir().unwrap();
        let files = LocalFiles::new(profile.path());
        fs::create_dir(&files.temporary).unwrap();
        let id = uuid::Uuid::new_v4();
        let body = b"ID3abcdef";
        fs::write(files.temporary.join(format!("{id}.mp3")), body).unwrap();
        fs::write(files.temporary.join(format!("{id}.part")), body).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, "bytes=3-5".parse().unwrap());
        let uri = format!("/file/temporary/{id}.mp3");
        let response = files.serve(&uri, &Method::GET, &headers).await;
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 3-5/9");
        assert_eq!(
            &axum::body::to_bytes(response.into_body(), 9).await.unwrap()[..],
            b"abc"
        );
        assert_eq!(
            files.serve(&uri, &Method::HEAD, &headers).await.headers()[header::CONTENT_LENGTH],
            "9"
        );
        assert_eq!(
            files
                .serve(
                    &format!("/file/temporary/{id}.part"),
                    &Method::GET,
                    &headers
                )
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn grants_reject_path_components_and_media_ranges_stay_within_the_file() {
        assert!(valid_audio_id("01234567-abcd-efab-cdef-0123456789ab.mp3"));
        assert!(!valid_audio_id(
            "../01234567-abcd-efab-cdef-0123456789ab.mp3"
        ));
        assert!(!valid_audio_id(
            "01234567-abcd-efab-cdef-0123456789ab.mp3\0"
        ));
        assert_eq!(range("bytes=3-20", 10), Some((3, 9)));
        assert_eq!(range("bytes=-12", 10), Some((0, 9)));
        assert_eq!(range("bytes=10-", 10), None);
        assert_eq!(range("bytes=0-8,20-30", 50), None);
        assert_eq!(range("bytes=-0", 10), None);
        assert_eq!(
            encode_component("a #под.jpg"),
            "a%20%23%D0%BF%D0%BE%D0%B4.jpg"
        );
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[tokio::test]
    async fn wallpaper_access_survives_restart_but_never_grants_adjacent_files() {
        let profile = tempfile::tempdir().unwrap();
        let path = profile.path().join("Мой фон.jpg");
        fs::write(&path, b"0123456789").unwrap();
        let files = LocalFiles::new(profile.path());
        let selected = files.select_wallpaper(&path).unwrap();
        let entry = selected["filePath"]
            .as_str()
            .unwrap()
            .strip_prefix("media://local/")
            .unwrap();
        let files = LocalFiles::new(profile.path());
        assert!(files.wallpaper(entry).is_some());
        assert!(files
            .wallpaper(&format!("{}/other.jpg", entry.split('/').next().unwrap()))
            .is_none());
        for (value, expected) in [
            ("bytes=-3", (7, 9)),
            ("bytes=3-", (3, 9)),
            ("bytes=1-25", (1, 9)),
        ] {
            assert_eq!(range(value, 10), Some(expected));
        }
        let result = read_file(&path, &Method::HEAD, &HeaderMap::new())
            .await
            .unwrap();
        assert_eq!(result.headers()[header::CONTENT_LENGTH], "10");
        assert!(axum::body::to_bytes(result.into_body(), 1)
            .await
            .unwrap()
            .is_empty());
        fs::write(&files.grant_record, b"invalid").unwrap();
        assert!(LocalFiles::new(profile.path()).wallpaper(entry).is_none());
    }
}
