use crate::{
    desktop::MAIN,
    media::{audio_extension, Media},
};
use serde_json::{json, Value};
use soso_library_db::{OfflineEntry, OfflineIndex};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{
    ipc::{InvokeBody, Request},
    Manager, WebviewWindow,
};
use tempfile::NamedTempFile;
use tokio::sync::Mutex;
use uuid::Uuid;

const CHUNK: usize = 256 * 1024;
const AUDIO_LIMIT: u64 = 100 * 1024 * 1024;
const COVER_LIMIT: u64 = 5 * 1024 * 1024;

pub struct OfflineCache {
    store: Result<Arc<Mutex<Store>>, String>,
    staging: PathBuf,
}

struct Store {
    index: OfflineIndex,
    media: Media,
    staging: PathBuf,
    stages: HashMap<Uuid, Stage>,
}

struct Stage {
    key: String,
    legacy: bool,
    audio: Option<NamedTempFile>,
    cover: Option<NamedTempFile>,
}

impl OfflineCache {
    pub fn new(profile: &Path, media: Media) -> Self {
        let staging = profile.join("offline-staging");
        let store = Store::open(profile, media, staging.clone())
            .map(|store| Arc::new(Mutex::new(store)))
            .map_err(|error| error.to_string());
        Self { store, staging }
    }

    pub fn staging(&self) -> Result<&Path, String> {
        self.store.as_ref().map_err(Clone::clone)?;
        Ok(&self.staging)
    }

    async fn run<T: Send + 'static>(
        &self,
        action: impl FnOnce(&mut Store) -> io::Result<T> + Send + 'static,
    ) -> Result<T, String> {
        let store = self.store.as_ref().map_err(Clone::clone)?.clone();
        let mut store = store.lock_owned().await;
        tauri::async_runtime::spawn_blocking(move || action(&mut store))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }

    pub async fn dispatch(&self, command: String, args: Vec<Value>) -> Result<Value, String> {
        self.run(move |store| store.dispatch(&command, &args)).await
    }
}

impl Store {
    fn open(profile: &Path, media: Media, staging: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(&staging)?;
        for entry in fs::read_dir(&staging)? {
            let entry = entry?;
            if entry.file_type()?.is_file() {
                if let Some(name) = entry.file_name().to_str() {
                    let download = name.split_once('.').is_some_and(|(id, ext)| {
                        Uuid::parse_str(id).is_ok()
                            && (ext == "part" || media.files().audio_path(name).is_some())
                    });
                    if download || name.starts_with(".offline-chunk-") {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
        }
        let index = OfflineIndex::open(&profile.join("offline-cache.sqlite"))?;
        let store = Self {
            index,
            media,
            staging,
            stages: HashMap::new(),
        };
        store.cleanup()?;
        Ok(store)
    }

    fn dispatch(&mut self, command: &str, args: &[Value]) -> io::Result<Value> {
        let first = args.first().unwrap_or(&Value::Null);
        let key = first.as_str().unwrap_or_default();
        let second = args.get(1).unwrap_or(&Value::Null);
        match command {
            "offline:isMigrated" => Ok(json!(self.index.migrated()?)),
            "offline:finishMigration" => {
                let pending = first
                    .as_array()
                    .ok_or_else(|| io::Error::other("Missing offline removal journal"))?;
                let files = self.media.files();
                let ids = pending
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|id| files.audio_path(id).is_some());
                self.index.finish_migration(ids)?;
                self.cleanup()?;
                Ok(Value::Null)
            }
            "offline:begin" => self.begin(key, *second == true),
            "offline:commit" => {
                let result = self.commit(parse_id(key)?, second);
                if result.is_err() {
                    let _ = self.cleanup();
                }
                result
            }
            "offline:cancel" => {
                self.stages.remove(&parse_id(key)?);
                if let Some(id) = second.as_str() {
                    if self.media.files().audio_path(id).is_some() {
                        self.remove_file(&self.staging.join(id))?;
                    }
                }
                Ok(Value::Null)
            }
            "offline:get" => self.entry(key),
            "offline:keys" => Ok(json!(self.index.keys()?)),
            "offline:list" => Ok(Value::Array(self.index.entries()?)),
            "offline:stats" => self.index.stats(),
            "offline:remove" => {
                self.stages.retain(|_, stage| stage.key != key);
                self.index.remove(Some(key))?;
                Ok(json!(self.cleanup()?))
            }
            "offline:clear" => {
                self.stages.clear();
                self.index.remove(None)?;
                Ok(json!(self.cleanup()?))
            }
            _ => Err(io::Error::other("Unknown offline storage action")),
        }
    }

    fn begin(&mut self, key: &str, legacy: bool) -> io::Result<Value> {
        if key.is_empty() || key.encode_utf16().count() > 512 || key.bytes().any(|byte| byte < 32) {
            return Err(io::Error::other("Invalid offline track key"));
        }
        if legacy && (self.index.migrated()? || !self.entry(key)?.is_null()) {
            return Ok(Value::Null);
        }
        self.stages
            .retain(|_, stage| stage.key != key || stage.legacy != legacy);
        if self.stages.len() >= 48 {
            return Err(io::Error::other("Too many staged offline downloads"));
        }
        let id = Uuid::new_v4();
        self.stages.insert(
            id,
            Stage {
                key: key.to_owned(),
                legacy,
                audio: None,
                cover: None,
            },
        );
        Ok(json!(id.to_string()))
    }

    fn append(&mut self, id: Uuid, cover: bool, bytes: &[u8]) -> io::Result<()> {
        let stage = self
            .stages
            .get_mut(&id)
            .ok_or_else(|| io::Error::other("Offline download is no longer active"))?;
        let (target, max) = if cover {
            (&mut stage.cover, COVER_LIMIT)
        } else if stage.legacy {
            (&mut stage.audio, AUDIO_LIMIT)
        } else {
            return Err(io::Error::other("Native audio is downloaded directly"));
        };
        if target.is_none() {
            *target = Some(
                tempfile::Builder::new()
                    .prefix(".offline-chunk-")
                    .tempfile_in(&self.staging)?,
            );
        }
        let file = target.as_mut().expect("staging file exists");
        if file.as_file().metadata()?.len() + bytes.len() as u64 > max {
            return Err(io::Error::other("Offline file exceeds size limit"));
        }
        file.write_all(bytes)
    }

    fn commit(&mut self, ticket: Uuid, input: &Value) -> io::Result<Value> {
        let stage = self
            .stages
            .remove(&ticket)
            .ok_or_else(|| io::Error::other("Offline download is no longer active"))?;
        if stage.legacy && !self.entry(&stage.key)?.is_null() {
            return Ok(json!(true));
        }
        let mut metadata = input["metadata"].clone();
        if !metadata.is_object() || metadata["trackId"] != stage.key {
            return Err(io::Error::other("Invalid offline track metadata"));
        }
        let files = self.media.files();
        let (audio, audio_bytes) = if let Some(id) = input["fileId"].as_str() {
            let destination = files
                .audio_path(id)
                .ok_or_else(|| io::Error::other("Invalid offline file ID"))?;
            let size = if stage.legacy {
                fs::metadata(
                    files
                        .existing_audio(id)
                        .ok_or_else(|| io::Error::other("Legacy offline audio is missing"))?,
                )?
                .len()
            } else {
                let source = self.staging.join(id);
                let meta = fs::symlink_metadata(&source)?;
                if !meta.is_file() || meta.len() < 20000 || meta.len() > AUDIO_LIMIT {
                    return Err(io::Error::other("Invalid staged offline audio"));
                }
                self.index.schedule_removal("audio", id)?;
                fs::create_dir_all(&files.offline)?;
                fs::rename(source, destination)?;
                meta.len()
            };
            (id.to_owned(), size)
        } else {
            let file = stage
                .audio
                .ok_or_else(|| io::Error::other("Missing offline audio"))?;
            self.save_imported_audio(file, ticket)?
        };
        let (cover, cover_bytes) = match stage.cover {
            Some(file) => self.save_cover(file, ticket)?,
            None => (None, 0),
        };
        let size = (audio_bytes + cover_bytes) as i64;
        metadata["nativeStored"] = json!(true);
        metadata["nativeFileId"] = json!(audio);
        metadata["sizeBytes"] = json!(size);
        self.index.store(
            &stage.key,
            &OfflineEntry {
                audio,
                cover,
                metadata,
            },
            size,
        )?;
        self.cleanup()?;
        Ok(json!(true))
    }

    fn save_imported_audio(
        &self,
        mut file: NamedTempFile,
        ticket: Uuid,
    ) -> io::Result<(String, u64)> {
        let size = file.as_file().metadata()?.len();
        if !(20_000..=AUDIO_LIMIT).contains(&size) {
            return Err(io::Error::other("Invalid legacy audio size"));
        }
        let mut header = [0; 32];
        file.rewind()?;
        file.read_exact(&mut header)?;
        let extension = audio_extension(&header)
            .or_else(|| plausible_binary(&header).then_some("bin"))
            .ok_or_else(|| io::Error::other("Invalid legacy audio format"))?;
        let id = format!("{ticket}.{extension}");
        let files = self.media.files();
        let path = files
            .audio_path(&id)
            .ok_or_else(|| io::Error::other("Invalid imported audio filename"))?;
        fs::create_dir_all(&files.offline)?;
        self.index.schedule_removal("audio", &id)?;
        file.as_file().sync_all()?;
        file.persist_noclobber(path).map_err(|error| error.error)?;
        Ok((id, size))
    }

    fn save_cover(
        &self,
        mut file: NamedTempFile,
        ticket: Uuid,
    ) -> io::Result<(Option<String>, u64)> {
        let size = file.as_file().metadata()?.len();
        if !(501..=COVER_LIMIT).contains(&size) {
            return Ok((None, 0));
        }
        let mut header = [0; 12];
        file.rewind()?;
        file.read_exact(&mut header)?;
        let Some(extension) = cover_extension(&header) else {
            return Ok((None, 0));
        };
        let id = format!("{ticket}.{extension}");
        let files = self.media.files();
        let path = files
            .cover_path(&id)
            .ok_or_else(|| io::Error::other("Invalid offline cover filename"))?;
        fs::create_dir_all(&files.offline_covers)?;
        self.index.schedule_removal("cover", &id)?;
        file.as_file().sync_all()?;
        file.persist_noclobber(path).map_err(|error| error.error)?;
        Ok((Some(id), size))
    }

    fn entry(&self, key: &str) -> io::Result<Value> {
        let Some(entry) = self.index.entry(key)? else {
            return Ok(Value::Null);
        };
        let files = self.media.files();
        if files.existing_audio(&entry.audio).is_none() {
            return Ok(Value::Null);
        }
        let cover = entry
            .cover
            .filter(|cover| files.existing_cover(cover).is_some());
        Ok(
            json!({"audio":format!("media://offline/{}", entry.audio), "cover":cover.map(|cover| format!("media://offline-cover/{cover}"))}),
        )
    }

    fn cleanup(&self) -> io::Result<bool> {
        let files = self.media.files();
        let mut complete = true;
        for (kind, id) in self.index.pending()? {
            let path = match kind.as_str() {
                "audio" => files.audio_path(&id),
                "cover" => files.cover_path(&id),
                _ => None,
            };
            if path
                .as_deref()
                .is_none_or(|path| self.remove_file(path).is_ok())
            {
                self.index.removal_done(&kind, &id)?;
            } else {
                complete = false;
            }
        }
        Ok(complete)
    }

    fn remove_file(&self, path: &Path) -> io::Result<()> {
        match fs::remove_file(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }
}

fn parse_id(id: &str) -> io::Result<Uuid> {
    Uuid::parse_str(id).map_err(|_| io::Error::other("Invalid offline download token"))
}

fn plausible_binary(header: &[u8; 32]) -> bool {
    let text = String::from_utf8_lossy(header).to_ascii_lowercase();
    !text.starts_with(['<', '{', '['])
        && !text.contains("error")
        && header
            .iter()
            .filter(|byte| (0x20..=0x7e).contains(*byte))
            .count()
            < 28
}

fn cover_extension(header: &[u8; 12]) -> Option<&'static str> {
    if header.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if header.starts_with(b"\xff\xd8\xff") {
        Some("jpg")
    } else if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        Some("gif")
    } else if header.starts_with(b"RIFF") && &header[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

#[tauri::command]
pub async fn offline_cache_chunk(
    window: WebviewWindow,
    request: Request<'_>,
) -> Result<(), String> {
    if window.label() != MAIN {
        return Err("Offline cache upload is unavailable in this window".into());
    }
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary offline cache data".into());
    };
    if bytes.is_empty() || bytes.len() > CHUNK {
        return Err("Invalid offline cache chunk size".into());
    }
    let headers = request.headers();
    let id = headers
        .get("x-soso-offline-id")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing offline cache ID")?;
    let id = parse_id(id).map_err(|error| error.to_string())?;
    let cover = headers
        .get("x-soso-offline-part")
        .is_some_and(|value| value == "cover");
    let bytes = bytes.clone();
    window
        .state::<OfflineCache>()
        .run(move |store| store.append(id, cover, &bytes))
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn legacy_audio_and_artwork_move_to_native_index_and_removal_survives_reload() {
        let profile = tempfile::tempdir().unwrap();
        let media = Media::start(profile.path(), None).await.unwrap();
        let staging = profile.path().join("staging");
        let mut store = Store::open(profile.path(), media.clone(), staging.clone()).unwrap();
        let ticket = store.begin("sc_legacy", true).unwrap();
        let parse = |value: &Value| parse_id(value.as_str().unwrap()).unwrap();
        let mut audio = vec![0; 32000];
        audio[..3].copy_from_slice(b"ID3");
        let mut cover = vec![0; 1024];
        cover[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        for bytes in audio.chunks(512) {
            store.append(parse(&ticket), false, bytes).unwrap();
        }
        store.append(parse(&ticket), true, &cover).unwrap();
        assert_eq!(
            store
                .commit(
                    parse(&ticket),
                    &json!({"metadata":{"trackId":"sc_legacy","title":"Track"}})
                )
                .unwrap(),
            true
        );
        let entry = store.index.entry("sc_legacy").unwrap().unwrap();
        let stale = format!("{}.mp3", Uuid::new_v4());
        let path = media.files().audio_path(&stale).unwrap();
        fs::write(&path, &audio).unwrap();
        store
            .dispatch(
                "offline:finishMigration",
                &[json!([entry.audio, stale, "../outside.mp3"])],
            )
            .unwrap();
        assert!(!path.exists());
        assert_eq!(
            fs::read(media.files().existing_audio(&entry.audio).unwrap()).unwrap(),
            audio
        );
        assert_eq!(
            fs::read(
                media
                    .files()
                    .existing_cover(entry.cover.as_deref().unwrap())
                    .unwrap()
            )
            .unwrap(),
            cover
        );
        assert_eq!(store.index.stats().unwrap()["totalBytes"], 33024);

        let late = store.begin("sc_legacy", false).unwrap();
        store.index.remove(Some("sc_legacy")).unwrap();
        drop(store);
        let mut reopened = Store::open(profile.path(), media.clone(), staging).unwrap();
        assert!(reopened.index.migrated().unwrap());
        assert!(reopened.entry("sc_legacy").unwrap().is_null());
        assert!(reopened
            .commit(parse(&late), &json!({"metadata":{"trackId":"sc_legacy"}}))
            .is_err());
        assert!(media.files().existing_audio(&entry.audio).is_none());
        assert!(media
            .files()
            .existing_cover(entry.cover.as_deref().unwrap())
            .is_none());
        assert_eq!(reopened.index.stats().unwrap()["pendingRemovals"], 0);
    }
}
