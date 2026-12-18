use crate::{
    desktop::MAIN,
    runtime::{emit, Runtime},
};
use serde_json::{json, Value};
use soso_library_db::{Library, LibraryMutation};
use std::{
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Manager};
use tokio::sync::Mutex as AsyncMutex;

const RECOVERED: &str =
    "Медиатека восстановлена из резервной копии. Исходный повреждённый файл сохранён.";
const BACKUP_ERROR: &str =
    "Не удалось сохранить резервную копию медиатеки. Проверьте место на диске.";

pub struct LibraryHost {
    library: Arc<AsyncMutex<Library>>,
    status: Mutex<Value>,
}

impl LibraryHost {
    pub fn open(profile: &Path) -> io::Result<Self> {
        let library = Library::open(Some(&profile.join("soso_music.sqlite")))?;
        let status = if library.recovered() {
            json!({"state":"recovered","message":RECOVERED})
        } else {
            json!({"state":"ready"})
        };
        Ok(Self {
            library: Arc::new(AsyncMutex::new(library)),
            status: Mutex::new(status),
        })
    }

    async fn run<T: Send + 'static>(
        &self,
        action: impl FnOnce(&mut Library) -> io::Result<T> + Send + 'static,
    ) -> Result<T, String> {
        let mut library = self.library.clone().lock_owned().await;
        tauri::async_runtime::spawn_blocking(move || action(&mut library))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }

    fn status(&self) -> Result<Value, String> {
        Ok(self
            .status
            .lock()
            .map_err(|_| "Library status unavailable")?
            .clone())
    }

    fn publish_backup(&self, app: &AppHandle, result: Result<(), String>) {
        let Ok(mut status) = self.status.lock() else {
            return;
        };
        let next = match result {
            Ok(()) if status["state"] == "error" => json!({"state":"ready"}),
            Ok(()) => return,
            Err(error) => {
                eprintln!("SoSo Music library backup failed: {error}");
                json!({"state":"error","message":BACKUP_ERROR})
            }
        };
        if *status != next {
            *status = next;
            emit(app, MAIN, "library:persistenceStatus", json!([*status]));
        }
    }

    async fn publish_change(&self, app: &AppHandle, mutation: &LibraryMutation) {
        if mutation.changed {
            if let Some(runtime) = app.try_state::<Runtime>() {
                runtime.library_changed(mutation.taste_changed).await;
            }
        }
    }

    pub async fn dispatch(
        &self,
        app: &AppHandle,
        command: String,
        args: Vec<Value>,
        missing: Vec<usize>,
    ) -> Result<Option<Value>, String> {
        if command == "library:persistenceStatus" {
            return self.status().map(Some);
        }
        let taste_change = command == "tastePolicy:setExcluded";
        let (response, backup) = self
            .run(move |library| {
                if let Some(value) = library.read_local(&command, &args, &missing)? {
                    return Ok((
                        Some(LibraryMutation {
                            value,
                            changed: false,
                            taste_changed: false,
                        }),
                        None,
                    ));
                }
                let response = if command == "tastePolicy:setExcluded" {
                    Some(library.set_taste_excluded(args.first().unwrap_or(&Value::Null))?)
                } else {
                    library.write_local(&command, &args)?
                };
                let backup = response
                    .as_ref()
                    .filter(|result| result.changed)
                    .map(|_| library.backup_if_due().map_err(|error| error.to_string()));
                Ok((response, backup))
            })
            .await?;
        if let Some(backup) = backup {
            self.publish_backup(app, backup);
        }
        if let Some(response) = response {
            self.publish_change(app, &response).await;
            if taste_change && response.changed {
                emit(app, MAIN, "tastePolicy:changed", json!([response.value]));
            }
            return Ok(Some(response.value));
        }
        Ok(None)
    }

    pub async fn cached_lyrics(&self, key: String) -> Result<Option<Value>, String> {
        self.run(move |library| library.cached_lyrics(&key)).await
    }

    pub async fn write_provider_data(
        &self,
        app: &AppHandle,
        command: String,
        request: Value,
    ) -> Result<Value, String> {
        let (mutation, backup) = self
            .run(move |library| {
                let mutation = library.write_provider_data(&command, &request)?;
                let backup = mutation
                    .changed
                    .then(|| library.backup_if_due().map_err(|error| error.to_string()));
                Ok((mutation, backup))
            })
            .await?;
        if let Some(backup) = backup {
            self.publish_backup(app, backup);
        }
        Ok(mutation.value)
    }

    pub async fn export(&self) -> Result<Value, String> {
        self.run(|library| library.export_backup()).await
    }

    pub async fn import(&self, app: &AppHandle, input: Value) -> Result<Value, String> {
        let (mutation, policy, backup) = self
            .run(move |library| {
                let prior = library.taste_policy()?["revision"].clone();
                let mutation = library.import_backup(&input);
                let policy = if mutation.changed {
                    let policy = library.taste_policy()?;
                    (policy["revision"] != prior).then_some(policy)
                } else {
                    None
                };
                let backup = mutation
                    .changed
                    .then(|| library.backup_if_due().map_err(|error| error.to_string()));
                Ok((mutation, policy, backup))
            })
            .await?;
        if let Some(backup) = backup {
            self.publish_backup(app, backup);
        }
        self.publish_change(app, &mutation).await;
        if let Some(policy) = policy {
            emit(app, MAIN, "tastePolicy:changed", json!([policy]));
        }
        Ok(mutation.value)
    }

    pub async fn export_file(&self, path: PathBuf) -> Result<Value, String> {
        let result = self.export().await?;
        if result["success"] != true {
            return Ok(result);
        }
        let saved = tauri::async_runtime::spawn_blocking(move || -> io::Result<Value> {
            let directory = path
                .parent()
                .ok_or_else(|| io::Error::other("Invalid backup path"))?;
            let mut file = tempfile::NamedTempFile::new_in(directory)?;
            serde_json::to_writer_pretty(&mut file, &result["payload"])?;
            file.flush()?;
            file.as_file().sync_all()?;
            file.persist(&path).map_err(|error| error.error)?;
            Ok(json!({"success":true,"filePath":path,"stats":result["stats"]}))
        })
        .await
        .map_err(|error| error.to_string())?;
        Ok(saved.unwrap_or_else(
            |error| json!({"success":false,"error":"FILE_WRITE_ERROR","message":error.to_string()}),
        ))
    }

    pub async fn import_file(&self, app: &AppHandle, path: PathBuf) -> Result<Value, String> {
        match tokio::fs::read_to_string(path).await {
            Ok(contents) => self.import(app, Value::String(contents)).await,
            Err(error) => {
                Ok(json!({"success":false,"error":"FILE_READ_ERROR","message":error.to_string()}))
            }
        }
    }

    pub async fn flush(&self) -> Result<(), String> {
        self.run(Library::flush_backup).await
    }
}
