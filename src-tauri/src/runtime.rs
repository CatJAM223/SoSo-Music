use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::{mpsc, oneshot, watch},
};
use tokio_util::sync::CancellationToken;

#[cfg(windows)]
mod lastfm;
#[cfg(windows)]
mod proxy;

const REPLY_LIMIT: usize = 192 * 1024 * 1024;
const PENDING_LIMIT: usize = 192;
type ResultBody = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<ResultBody>>>>;

#[derive(Clone, Serialize)]
struct DesktopEvent {
    channel: String,
    args: Value,
}

#[derive(Clone)]
pub struct Runtime {
    ready: watch::Receiver<Option<Result<RunningRuntime, String>>>,
}

impl Runtime {
    pub fn launch(app: AppHandle, directory: PathBuf, profile: PathBuf) -> Self {
        let (ready, receiver) = watch::channel(None);
        tauri::async_runtime::spawn(async move {
            let runtime = RunningRuntime::start(app, &directory, &profile).await;
            if let Err(error) = &runtime {
                eprintln!("SoSo Music online services: {error}");
            }
            let _ = ready.send(Some(runtime));
        });
        Self { ready: receiver }
    }

    pub async fn request(
        &self,
        owner: &str,
        channel: &str,
        args: Vec<Value>,
        missing: Vec<usize>,
    ) -> ResultBody {
        let mut ready = self.ready.clone();
        let runtime = ready
            .wait_for(Option::is_some)
            .await
            .map_err(|_| "Desktop services have stopped".to_owned())?
            .as_ref()
            .cloned()
            .ok_or("Desktop services are unavailable")??;
        runtime.request(owner, channel, args, missing).await
    }

    pub async fn library_changed(&self, taste_changed: bool) {
        let runtime = self
            .ready
            .borrow()
            .as_ref()
            .and_then(|ready| ready.as_ref().ok())
            .cloned();
        if let Some(runtime) = runtime {
            let _ = runtime
                .sender
                .send(json!({"notice":"library:changed","tasteChanged":taste_changed}))
                .await;
        }
    }
}

#[derive(Clone)]
struct RunningRuntime {
    sender: mpsc::Sender<Value>,
    pending: Pending,
    sequence: Arc<AtomicU64>,
}

impl RunningRuntime {
    async fn start(app: AppHandle, directory: &Path, profile: &Path) -> Result<Self, String> {
        // The Node module loader expects conventional Windows paths for the entry script.
        let directory = dunce::simplified(directory);
        let profile = dunce::simplified(profile);
        let node = directory.join(if cfg!(windows) { "node.exe" } else { "node" });
        let mut command = Command::new(node);
        command
            .arg(directory.join("services.cjs"))
            .arg(profile)
            .arg(directory)
            .arg(if app.state::<crate::privacy::Privacy>().active {
                "private"
            } else {
                "normal"
            })
            .current_dir(profile)
            .env_remove("NODE_OPTIONS")
            .env("NODE_USE_ENV_PROXY", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            proxy::inherit_system_proxy(&mut command);
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .spawn()
            .map_err(|error| format!("Desktop services: {error}"))?;
        let stdin = child.stdin.take().ok_or("Desktop service input missing")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("Desktop service output missing")?;
        let (sender, receiver) = mpsc::channel(64);
        let (ready, ready_reply) = oneshot::channel();
        let pending: Pending = Arc::default();
        tauri::async_runtime::spawn(write_requests(stdin, receiver, pending.clone()));
        tauri::async_runtime::spawn(read_replies(
            app,
            stdout,
            pending.clone(),
            ready,
            child,
            sender.clone(),
        ));
        tokio::time::timeout(Duration::from_secs(30), ready_reply)
            .await
            .map_err(|_| "Desktop services did not start in time".to_owned())?
            .map_err(|_| "Desktop services closed during initialization".to_owned())??;
        Ok(Self {
            sender,
            pending,
            sequence: Arc::default(),
        })
    }

    async fn request(
        &self,
        owner: &str,
        channel: &str,
        args: Vec<Value>,
        missing: Vec<usize>,
    ) -> ResultBody {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let (respond, reply) = oneshot::channel();
        {
            let mut pending = self
                .pending
                .lock()
                .map_err(|_| "Desktop request queue unavailable")?;
            if pending.len() >= PENDING_LIMIT {
                return Err("Desktop request queue is full".to_owned());
            }
            pending.insert(id, respond);
        }
        let packet = json!({ "id": id, "owner": owner, "channel": channel, "args": args, "missing": missing });
        let result = tokio::time::timeout(Duration::from_secs(95), async {
            self.sender
                .send(packet)
                .await
                .map_err(|_| "Desktop services have stopped".to_owned())?;
            reply
                .await
                .map_err(|_| "Desktop services have stopped".to_owned())?
        })
        .await;
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&id);
        }
        result.unwrap_or_else(|_| Err("Desktop request timed out".to_owned()))
    }
}

pub fn resource_directory(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(directory) = std::env::var_os("SOSO_TAURI_RUNTIME_DIR") {
        return Ok(PathBuf::from(directory));
    }
    let bundled = app
        .path()
        .resource_dir()
        .map(|directory| directory.join("runtime"))
        .map_err(|error| error.to_string())?;
    if cfg!(debug_assertions) && !bundled.is_dir() {
        return Ok(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build/tauri/runtime"));
    }
    Ok(bundled)
}

async fn write_requests(
    mut stdin: tokio::process::ChildStdin,
    mut receiver: mpsc::Receiver<Value>,
    pending: Pending,
) {
    while let Some(value) = receiver.recv().await {
        let mut bytes = value.to_string().into_bytes();
        bytes.push(b'\n');
        if stdin.write_all(&bytes).await.is_err() {
            fail_pending(&pending);
            return;
        }
    }
    let _ = stdin.shutdown().await;
}

async fn read_replies(
    app: AppHandle,
    stdout: tokio::process::ChildStdout,
    pending: Pending,
    ready: oneshot::Sender<Result<(), String>>,
    mut child: tokio::process::Child,
    sender: mpsc::Sender<Value>,
) {
    let mut reader = BufReader::new(stdout);
    let mut ready = Some(ready);
    let mut line = Vec::new();
    let native_active: Arc<Mutex<HashMap<u64, CancellationToken>>> = Arc::default();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line).await {
            Ok(length) if length > 0 && length <= REPLY_LIMIT => {}
            _ => break,
        }
        let Ok(packet) = serde_json::from_slice::<Value>(&line) else {
            break;
        };
        if let Some(id) = packet["id"].as_u64() {
            let request = pending
                .lock()
                .ok()
                .and_then(|mut pending| pending.remove(&id));
            if let Some(request) = request {
                let result = if let Some(error) = packet["error"].as_str() {
                    Err(error.to_owned())
                } else {
                    Ok(packet.get("result").cloned().unwrap_or(Value::Null))
                };
                let _ = request.send(result);
            }
        } else if let Some(channel) = packet["event"].as_str() {
            if let Some(target) = packet["target"].as_str() {
                emit(&app, target, channel, packet["args"].clone());
            }
        } else if let Some(id) = packet["nativeCancel"].as_u64() {
            if let Some(cancel) = native_active
                .lock()
                .ok()
                .and_then(|active| active.get(&id).cloned())
            {
                cancel.cancel();
            }
        } else if let Some(id) = packet["nativeId"].as_u64() {
            let cancel = CancellationToken::new();
            let queued = native_active.lock().is_ok_and(|mut active| {
                if active.len() >= 32 || active.contains_key(&id) {
                    return false;
                }
                active.insert(id, cancel.clone());
                true
            });
            if !queued {
                let _ = sender
                    .send(json!({ "nativeId": id, "error": "Native request queue is full" }))
                    .await;
                continue;
            }
            let active = native_active.clone();
            let sender = sender.clone();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let result = tokio::select! {
                    _ = cancel.cancelled() => Err("Native request cancelled".into()),
                    response = native_request(&app, packet) => response,
                };
                if let Ok(mut active) = active.lock() {
                    active.remove(&id);
                }
                let reply = match result {
                    Ok(result) => json!({ "nativeId": id, "result": result }),
                    Err(error) => json!({ "nativeId": id, "error": error }),
                };
                let _ = sender.send(reply).await;
            });
        } else if let Some(ready) = ready.take() {
            let result = if packet["ready"] == true {
                Ok(())
            } else {
                Err(packet["error"]
                    .as_str()
                    .unwrap_or("Desktop initialization failed")
                    .to_owned())
            };
            let _ = ready.send(result);
        }
    }
    if let Ok(active) = native_active.lock() {
        for cancel in active.values() {
            cancel.cancel();
        }
    }
    fail_pending(&pending);
    let _ = child.kill().await;
}

async fn native_request(app: &AppHandle, packet: Value) -> ResultBody {
    if let Some(reply) = app
        .state::<crate::privacy::Privacy>()
        .restrict(packet["operation"].as_str().unwrap_or_default())
    {
        return reply;
    }
    match packet["operation"].as_str() {
        #[cfg(windows)]
        Some("lastfm:protect" | "lastfm:unprotect") => lastfm::transform(&packet),
        Some("provider:recover") => {
            app.state::<crate::media::Media>()
                .recover_network()
                .map_err(|_| "Unable to refresh provider network")?;
            Ok(json!({ "refreshed": true }))
        }
        Some("provider:fetch") => {
            let request = serde_json::from_value(packet).map_err(|_| "Invalid provider request")?;
            let media = app.state::<crate::media::Media>();
            crate::media::provider_http::fetch(&media.client(), request)
                .await
                .map_err(str::to_owned)
        }
        Some(
            command @ ("library:linkRecordings"
            | "library:storeGenres"
            | "library:setAutoAnalyze"),
        ) => {
            let command = command.to_owned();
            app.state::<crate::library::LibraryHost>()
                .write_provider_data(app, command, packet)
                .await
        }
        Some("youtube:evaluateSignature") => {
            let code = packet["code"].as_str().ok_or("Invalid signature request")?;
            let cipher = app
                .try_state::<crate::auth::Cipher>()
                .ok_or("YouTube initialization is pending")?;
            cipher.evaluate(app, code).await
        }
        Some("youtube:resolveTvMediaUrl") => {
            let media = app
                .try_state::<crate::media::Media>()
                .ok_or("Media initialization is pending")?;
            let url = media.resolve_youtube_tv(packet).await?;
            Ok(json!({ "url": url }))
        }
        _ => Err("Unsupported native request".into()),
    }
}

fn fail_pending(pending: &Pending) {
    if let Ok(mut pending) = pending.lock() {
        for (_, reply) in pending.drain() {
            let _ = reply.send(Err("Desktop services have stopped".to_owned()));
        }
    }
}

pub fn emit(app: &AppHandle, target: &str, channel: &str, args: Value) {
    if let Some(window) = app.get_webview_window(target) {
        let _ = window.emit_to(
            target,
            "soso:desktop-event",
            DesktopEvent {
                channel: channel.to_owned(),
                args,
            },
        );
    }
}
