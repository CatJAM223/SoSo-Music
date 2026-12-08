use super::{domain, provider, Media};
use crate::{desktop::MAIN, runtime::emit};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{header, Client, Response, StatusCode, Url};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::AppHandle;
use tokio::{
    fs::{self as async_fs, File},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_BYTES: usize = 100 * 1024 * 1024;
const RANGE_BYTES: usize = 1024 * 1024;
const LIMIT: Duration = Duration::from_secs(60);
const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

#[derive(Default)]
pub struct Downloads {
    active: Mutex<HashMap<String, CancellationToken>>,
    transfer: tokio::sync::Mutex<()>,
}

struct Lease<'a> {
    active: &'a Mutex<HashMap<String, CancellationToken>>,
    key: String,
    cancel: CancellationToken,
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active.lock() {
            active.remove(&self.key);
        }
    }
}

impl Downloads {
    fn begin(&self, id: Option<&Value>) -> Result<Lease<'_>, String> {
        let key = if let Some(id) = id {
            id.as_str()
                .filter(|id| valid_id(id))
                .ok_or("Invalid stream request ID")?
                .to_owned()
        } else {
            // This prefix is outside the renderer-defined request ID alphabet.
            format!("#{}", Uuid::new_v4())
        };
        let cancel = CancellationToken::new();
        let mut active = self
            .active
            .lock()
            .map_err(|_| "Audio transfers unavailable")?;
        if active.len() >= 64 || active.contains_key(&key) {
            return Err("Too many stream requests".into());
        }
        active.insert(key.clone(), cancel.clone());
        Ok(Lease {
            active: &self.active,
            key,
            cancel,
        })
    }

    pub fn cancel(&self, id: &Value) {
        if let Some(cancel) = id
            .as_str()
            .and_then(|id| self.active.lock().ok()?.get(id).cloned())
        {
            cancel.cancel();
        }
    }

    pub async fn request(
        &self,
        app: &AppHandle,
        media: &Media,
        raw: &Value,
        id: Option<&Value>,
        max_bytes: Option<&Value>,
        disk: bool,
    ) -> Result<Value, String> {
        let Some(raw) = raw.as_str().filter(|value| !value.is_empty()) else {
            return if disk {
                Err("Invalid audio URL".into())
            } else {
                Ok(Value::Null)
            };
        };
        let lease = self.begin(id)?;
        let slot = tokio::select! {
            _ = lease.cancel.cancelled() => return transfer_result(Err("Audio download cancelled".into()), disk),
            slot = self.transfer.lock() => slot,
        };
        let progress_id = id
            .and_then(Value::as_str)
            .filter(|id| disk || id.len() <= 80);
        let mut progress = Progress {
            app,
            id: progress_id,
            loaded: 0,
            expected: 0,
            last: None,
        };
        let operation = async {
            let url = media
                .unwrap(raw)
                .and_then(|url| Url::parse(&url).ok())
                .ok_or("Invalid audio URL")?;
            let max = match max_bytes.filter(|value| !value.is_null()) {
                Some(value) => value
                    .as_f64()
                    .filter(|value| *value >= 1.0)
                    .ok_or("Invalid audio size limit")?
                    .min(MAX_BYTES as f64) as usize,
                None => MAX_BYTES,
            };
            if disk {
                store(
                    &media.0.client,
                    url,
                    &media.files().offline,
                    max,
                    &mut progress,
                    &lease.cancel,
                )
                .await
            } else {
                let mut sink = Sink::Memory(Vec::new());
                transfer(&media.0.client, url, max, &mut sink, &mut progress).await?;
                let Sink::Memory(bytes) = sink else {
                    unreachable!()
                };
                Ok(json!({"audioBase64": STANDARD.encode(bytes)}))
            }
        };
        let result = tokio::select! {
            _ = lease.cancel.cancelled() => Err("Audio download cancelled".into()),
            result = tokio::time::timeout(LIMIT, operation) => result.unwrap_or_else(|_| Err("Audio download timed out".into())),
        };
        drop(slot);
        transfer_result(result, disk)
    }
}

fn transfer_result(result: Result<Value, String>, disk: bool) -> Result<Value, String> {
    if disk {
        result
    } else {
        Ok(result.unwrap_or(Value::Null))
    }
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

struct Progress<'a> {
    app: &'a AppHandle,
    id: Option<&'a str>,
    loaded: usize,
    expected: usize,
    last: Option<Instant>,
}

impl Progress<'_> {
    fn report(&mut self, force: bool) {
        if let Some(id) = self.id {
            if force
                || self
                    .last
                    .is_none_or(|last| last.elapsed() >= Duration::from_millis(100))
            {
                self.last = Some(Instant::now());
                emit(
                    self.app,
                    MAIN,
                    "music:audioDownloadProgress",
                    json!([{
                        "requestId":id, "receivedBytes":self.loaded, "totalBytes":self.expected,
                    }]),
                );
            }
        }
    }
}

enum Sink {
    Memory(Vec<u8>),
    File(File),
}

impl Sink {
    async fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        match self {
            Self::Memory(current) => {
                current.extend_from_slice(bytes);
                Ok(())
            }
            Self::File(current) => current.write_all(bytes).await,
        }
    }

    async fn reset(&mut self) -> io::Result<()> {
        match self {
            Self::Memory(current) => {
                current.clear();
                Ok(())
            }
            Self::File(current) => {
                current.set_len(0).await?;
                current.seek(std::io::SeekFrom::Start(0)).await?;
                Ok(())
            }
        }
    }
}

struct Temporary(PathBuf);
impl Drop for Temporary {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

async fn store(
    client: &Client,
    url: Url,
    root: &Path,
    max: usize,
    progress: &mut Progress<'_>,
    cancel: &CancellationToken,
) -> Result<Value, String> {
    async_fs::create_dir_all(root).await.map_err(io_error)?;
    let token = Uuid::new_v4();
    let pending = Temporary(root.join(format!("{token}.part")));
    let file = fs::OpenOptions::new()
        .create_new(true)
        .read(true)
        .write(true)
        .open(&pending.0)
        .map_err(io_error)?;
    let mut sink = Sink::File(File::from_std(file));
    let size = transfer(client, url, max, &mut sink, progress).await?;
    if size < 20000 {
        return Err("Audio file is too small".into());
    }
    let Sink::File(mut file) = sink else {
        unreachable!()
    };
    file.seek(std::io::SeekFrom::Start(0))
        .await
        .map_err(io_error)?;
    let mut header = [0; 32];
    file.read_exact(&mut header).await.map_err(io_error)?;
    let extension = audio_extension(&header).ok_or("Downloaded file is not supported audio")?;
    file.sync_all().await.map_err(io_error)?;
    drop(file);
    if cancel.is_cancelled() {
        return Err("Audio download cancelled".into());
    }
    let id = format!("{token}.{extension}");
    // Commit after the final cancellation check. There are no await points in the rename.
    fs::rename(&pending.0, root.join(&id)).map_err(io_error)?;
    Ok(json!({"id": id, "size": size}))
}

fn io_error(error: io::Error) -> String {
    error.to_string()
}

fn audio_extension(header: &[u8; 32]) -> Option<&'static str> {
    if matches!(&header[4..8], b"ftyp" | b"styp") {
        Some("mp4")
    } else if header.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        Some("webm")
    } else if header.starts_with(b"OggS") {
        Some("ogg")
    } else if header.starts_with(b"ID3") {
        Some("mp3")
    } else if header[0] == 0xff && header[1] & 0xf6 == 0xf0 {
        Some("aac")
    } else if header[0] == 0xff && header[1] & 0xe0 == 0xe0 {
        Some("mp3")
    } else {
        None
    }
}

fn allowed(url: &Url) -> bool {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    url.host_str().is_some_and(|host| {
        provider(url).is_some()
            || matches!(host, "images.unsplash.com" | "lrclib.net")
            || [
                "youtube.com",
                "ytimg.com",
                "googleusercontent.com",
                "kugou.com",
            ]
            .iter()
            .any(|suffix| host != *suffix && domain(host, suffix))
    })
}

async fn request(
    client: &Client,
    mut url: Url,
    part: Option<(usize, usize)>,
) -> Result<(Response, Url), String> {
    for _ in 0..=5 {
        if !allowed(&url) {
            return Err("Audio URL is not an allowed HTTPS CDN".into());
        }
        let mut request = client
            .get(url.clone())
            .header(header::USER_AGENT, USER_AGENT)
            .header(header::ACCEPT_ENCODING, "identity");
        if let Some(origin) = provider(&url).filter(|origin| *origin != "https://www.youtube.com") {
            request = request
                .header(header::ORIGIN, origin)
                .header(header::REFERER, format!("{origin}/"));
        }
        if let Some((start, end)) = part {
            request = request.header(header::RANGE, format!("bytes={start}-{end}"));
        }
        let response = request.send().await.map_err(|_| "Audio request failed")?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or("Audio redirect has no destination")?;
            url = url.join(location).map_err(|_| "Invalid audio redirect")?;
            continue;
        }
        if !response.status().is_success() {
            return Err(format!("Audio HTTP {}", response.status().as_u16()));
        }
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();
        if [
            "text/html",
            "text/plain",
            "application/json",
            "application/xml",
            "text/xml",
        ]
        .iter()
        .any(|kind| content_type.contains(kind))
        {
            return Err("Audio CDN returned an error document".into());
        }
        return Ok((response, url));
    }
    Err("Too many audio redirects".into())
}

fn response_length(response: &Response) -> usize {
    response
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or_default()
}

fn validate_range(
    response: &Response,
    start: usize,
    end: usize,
    limit: usize,
    total: Option<usize>,
) -> Result<usize, String> {
    let parts = response
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split_once(' '))
        .filter(|(unit, _)| unit.eq_ignore_ascii_case("bytes"))
        .and_then(|(_, value)| value.split_once('/'))
        .and_then(|(range, size)| {
            let (left, right) = range.split_once('-')?;
            Some((
                left.parse::<usize>().ok()?,
                right.parse::<usize>().ok()?,
                size.parse::<usize>().ok()?,
            ))
        });
    if let Some((left, right, size)) = parts {
        if response.status() == StatusCode::PARTIAL_CONTENT
            && size > 0
            && size <= limit
            && left == start
            && right == end.min(size - 1)
            && total.is_none_or(|known| known == size)
        {
            return Ok(size);
        }
    }
    Err("Mismatched audio range response".into())
}

enum BodyError {
    Slow,
    Invalid(String),
}

async fn read(
    mut response: Response,
    max: usize,
    sink: &mut Sink,
    mut progress: Option<&mut Progress<'_>>,
    watch: bool,
) -> Result<usize, BodyError> {
    let advertised = response_length(&response);
    let too_large = || BodyError::Invalid("Audio response exceeds size limit".into());
    if advertised > max {
        return Err(too_large());
    }
    let mut loaded = 0;
    let started = Instant::now();
    loop {
        let chunk = if watch {
            tokio::time::timeout(Duration::from_secs(3), response.chunk())
                .await
                .map_err(|_| BodyError::Slow)?
        } else {
            response.chunk().await
        };
        let Some(chunk) =
            chunk.map_err(|_| BodyError::Invalid("Incomplete audio response".into()))?
        else {
            break;
        };
        loaded += chunk.len();
        if loaded > max {
            return Err(too_large());
        }
        sink.write(&chunk)
            .await
            .map_err(|error| BodyError::Invalid(io_error(error)))?;
        if let Some(progress) = progress.as_deref_mut() {
            progress.loaded += chunk.len();
            progress.report(false);
        }
        let seconds = started.elapsed().as_secs_f64();
        if watch && seconds >= 1.5 && (loaded as f64 / seconds) < 192.0 * 1024.0 {
            return Err(BodyError::Slow);
        }
    }
    if advertised != 0 && advertised != loaded {
        return Err(BodyError::Invalid("Incomplete audio response".into()));
    }
    Ok(loaded)
}

async fn fetch_range(
    client: &Client,
    url: &Url,
    start: usize,
    end: usize,
    total: usize,
) -> Result<Vec<u8>, String> {
    let (response, _) = request(client, url.clone(), Some((start, end))).await?;
    validate_range(&response, start, end, total, Some(total))?;
    let mut sink = Sink::Memory(Vec::new());
    let length = end - start + 1;
    let received = read(response, length, &mut sink, None, false)
        .await
        .map_err(read_error)?;
    if received != length {
        return Err("Incomplete audio range".into());
    }
    let Sink::Memory(part) = sink else {
        unreachable!()
    };
    Ok(part)
}

fn read_error(error: BodyError) -> String {
    match error {
        BodyError::Slow => "Audio download stalled".into(),
        BodyError::Invalid(reason) => reason,
    }
}

async fn transfer(
    client: &Client,
    url: Url,
    max: usize,
    sink: &mut Sink,
    progress: &mut Progress<'_>,
) -> Result<usize, String> {
    let youtube = url
        .host_str()
        .is_some_and(|host| host.ends_with(".googlevideo.com"));
    let (mut response, mut target) = request(client, url, None).await?;
    let length = |response: &Response, target: &Url| {
        let length = response_length(response);
        if length > 0 {
            return length;
        }
        target
            .query_pairs()
            .find(|(key, _)| key == "clen")
            .and_then(|(_, value)| value.parse::<usize>().ok())
            .unwrap_or_default()
    };
    if youtube && response.status() == StatusCode::OK {
        progress.expected = length(&response, &target);
        if progress.expected > max {
            return Err("Audio exceeds size limit".into());
        }
        let watch = progress.expected >= 2 * RANGE_BYTES;
        match read(response, max, sink, Some(progress), watch).await {
            Ok(actual) => return complete(progress, actual),
            Err(BodyError::Slow) => {
                sink.reset().await.map_err(io_error)?;
                progress.loaded = 0;
                (response, target) = request(client, target, Some((0, RANGE_BYTES - 1))).await?;
            }
            Err(error) => return Err(read_error(error)),
        }
    }
    if response.status() == StatusCode::PARTIAL_CONTENT {
        if !youtube {
            return Err("Unexpected partial audio".into());
        }
        let total = validate_range(&response, 0, RANGE_BYTES - 1, max, None)?;
        progress.expected = total;
        let first = RANGE_BYTES.min(total);
        if read(response, first, sink, Some(progress), false)
            .await
            .map_err(read_error)?
            != first
        {
            return Err("Incomplete first audio range".into());
        }
        let mut start = RANGE_BYTES;
        while start < total {
            let end = (start + RANGE_BYTES).min(total);
            let next = (end + RANGE_BYTES).min(total);
            let first = fetch_range(client, &target, start, end - 1, total);
            let second = async {
                if end < next {
                    fetch_range(client, &target, end, next - 1, total).await
                } else {
                    Ok(Vec::new())
                }
            };
            let (first, second) = tokio::try_join!(first, second)?;
            sink.write(&first).await.map_err(io_error)?;
            sink.write(&second).await.map_err(io_error)?;
            progress.loaded += first.len() + second.len();
            progress.report(false);
            start = next;
        }
        complete(progress, total)
    } else {
        progress.expected = length(&response, &target);
        if progress.expected > max {
            return Err("Audio exceeds size limit".into());
        }
        let loaded = read(response, max, sink, Some(progress), false)
            .await
            .map_err(read_error)?;
        complete(progress, loaded)
    }
}

fn complete(progress: &mut Progress<'_>, bytes: usize) -> Result<usize, String> {
    if progress.expected != 0 && progress.expected != bytes {
        return Err("Incomplete audio file".into());
    }
    progress.expected = bytes;
    progress.report(true);
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_download_rejects_redirects_outside_known_cdns_and_unauthorized_ids() {
        assert!(allowed(&Url::parse("https://i1.sndcdn.com/test").unwrap()));
        assert!(allowed(
            &Url::parse("https://rr1.googlevideo.com/videoplayback").unwrap()
        ));
        for raw in [
            "https://googlevideo.com.evil.invalid/a",
            "https://127.0.0.1:443/test",
            "file:///test",
        ] {
            assert!(!allowed(&Url::parse(raw).unwrap()));
        }
        assert!(valid_id("local_audio-cache01"));
        assert!(!valid_id("..\\private"));
    }
}
