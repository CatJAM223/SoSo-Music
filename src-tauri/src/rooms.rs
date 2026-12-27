use crate::{desktop::MAIN, runtime::emit};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::AppHandle;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdout, Command},
    sync::{mpsc, oneshot, Notify},
};

const REQUEST_LIMIT: usize = 64 * 1024;
const RESPONSE_LIMIT: usize = 128 * 1024;
const QUEUE_LIMIT: usize = 32;
const TIMEOUT: Duration = Duration::from_secs(35);
type Reply = Result<Value, String>;

pub struct Rooms {
    binary: PathBuf,
    worker: Mutex<Option<Arc<Worker>>>,
}

impl Rooms {
    pub fn new(resources: &Path) -> Self {
        Self {
            binary: resources.join(if cfg!(windows) {
                "soso-rooms.exe"
            } else {
                "soso-rooms"
            }),
            worker: Mutex::default(),
        }
    }

    pub async fn request(&self, app: &AppHandle, input: Value) -> Reply {
        let app = app.clone();
        self.dispatch(
            input,
            Arc::new(move |session| emit(&app, MAIN, "rooms:session", json!([session]))),
        )
        .await
    }

    async fn dispatch(&self, input: Value, publish: Publisher) -> Reply {
        let operation = input["op"].as_str().ok_or("invalid_command")?;
        if !matches!(
            operation,
            "status"
                | "networks"
                | "create"
                | "join"
                | "leave"
                | "command"
                | "pulse"
                | "synchronize"
        ) || serde_json::to_vec(&input)
            .map_err(|_| "invalid_command")?
            .len()
            > REQUEST_LIMIT
        {
            return Err("invalid_command".into());
        }

        let (worker, reply) = {
            let mut slot = self.worker.lock().map_err(|_| "connection_lost")?;
            if slot.as_ref().is_some_and(|worker| worker.stopped()) {
                *slot = None;
            }
            if operation == "leave" && slot.as_ref().is_some_and(|worker| worker.connecting()) {
                if let Some(worker) = slot.take() {
                    worker.stop("connection_lost", false);
                }
                return Ok(json!({ "status": "idle" }));
            }
            if slot.is_none() {
                if matches!(operation, "status" | "leave") {
                    return Ok(json!({ "status": "idle" }));
                }
                *slot = Some(Worker::spawn(&self.binary, publish)?);
            }
            let worker = slot.as_ref().unwrap();
            let reply = worker.submit(operation, &input["payload"])?;
            (worker.clone(), reply)
        };
        match tokio::time::timeout(TIMEOUT, reply).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err("connection_lost".into()),
            Err(_) => {
                worker.stop("native_rooms_timeout", true);
                Err("native_rooms_timeout".into())
            }
        }
    }

    pub fn stop(&self) {
        if let Ok(mut slot) = self.worker.lock() {
            if let Some(worker) = slot.take() {
                worker.stop("connection_lost", false);
            }
        }
    }
}

struct Pending {
    initializing: bool,
    response: oneshot::Sender<Reply>,
}

#[derive(Default)]
struct WorkerState {
    requests: HashMap<u64, Pending>,
    sequence: u64,
    closed: bool,
}

type Publisher = Arc<dyn Fn(Value) + Send + Sync>;
struct Worker {
    publish: Publisher,
    state: Mutex<WorkerState>,
    requests: mpsc::Sender<Vec<u8>>,
    shutdown: Notify,
}

impl Worker {
    fn spawn(binary: &Path, publish: Publisher) -> Result<Arc<Self>, String> {
        let mut command = Command::new(binary);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = command.spawn().map_err(|_| "native_rooms_unavailable")?;
        let mut stdin = child.stdin.take().ok_or("native_rooms_unavailable")?;
        let stdout = child.stdout.take().ok_or("native_rooms_unavailable")?;
        let (requests, mut pending) = mpsc::channel::<Vec<u8>>(QUEUE_LIMIT);
        let worker = Arc::new(Self {
            publish,
            requests,
            state: Mutex::default(),
            shutdown: Notify::new(),
        });
        let running = worker.clone();
        tauri::async_runtime::spawn(async move {
            let write = async {
                while let Some(frame) = pending.recv().await {
                    if stdin.write_all(&frame).await.is_err() {
                        break;
                    }
                }
            };
            tokio::select! {
                _ = running.shutdown.notified() => {}
                _ = running.receive(stdout) => {}
                _ = write => {}
                _ = child.wait() => {}
            }
            running.stop("connection_lost", true);
            let _ = child.kill().await;
        });
        Ok(worker)
    }

    fn stopped(&self) -> bool {
        self.state.lock().map_or(true, |state| state.closed)
    }

    fn connecting(&self) -> bool {
        self.state
            .lock()
            .is_ok_and(|state| state.requests.values().any(|request| request.initializing))
    }

    fn submit(&self, op: &str, payload: &Value) -> Result<oneshot::Receiver<Reply>, String> {
        let mut state = self.state.lock().map_err(|_| "connection_lost")?;
        if state.closed {
            return Err("connection_lost".into());
        }
        if state.requests.len() >= QUEUE_LIMIT {
            return Err("connection_busy".into());
        }
        state.sequence += 1;
        let id = state.sequence;
        let (response, receive) = oneshot::channel();
        let mut frame = json!({ "id": id, "op": op, "payload": payload })
            .to_string()
            .into_bytes();
        frame.push(b'\n');
        self.requests
            .try_send(frame)
            .map_err(|_| "connection_busy")?;
        state.requests.insert(
            id,
            Pending {
                initializing: matches!(op, "create" | "join"),
                response,
            },
        );
        Ok(receive)
    }

    async fn receive(&self, stream: ChildStdout) {
        let mut stream = BufReader::new(stream);
        let mut frame = Vec::new();
        loop {
            frame.clear();
            let read = (&mut stream)
                .take((RESPONSE_LIMIT + 1) as u64)
                .read_until(b'\n', &mut frame)
                .await;
            if !matches!(read, Ok(n) if (1..=RESPONSE_LIMIT).contains(&n)) {
                return;
            }
            let Ok(packet) = serde_json::from_slice::<Value>(&frame) else {
                return;
            };
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            if state.closed {
                return;
            }
            if let Some(id) = packet["id"].as_u64() {
                if let Some(request) = state.requests.remove(&id) {
                    let result = if let Some(reason) = packet["error"].as_str() {
                        Err(reason.to_owned())
                    } else {
                        Ok(packet["result"].clone())
                    };
                    let _ = request.response.send(result);
                }
            } else if packet["event"] == "session" {
                (self.publish)(packet["session"].clone());
            }
        }
    }

    fn stop(&self, reason: &str, publish: bool) {
        if let Ok(mut state) = self.state.lock() {
            if state.closed {
                return;
            }
            state.closed = true;
            for (_, request) in state.requests.drain() {
                let _ = request.response.send(Err(reason.to_owned()));
            }
            if publish {
                (self.publish)(json!({"status":"idle","error":reason}));
            }
        }
        self.shutdown.notify_one();
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[tokio::test]
    #[ignore = "run by testListeningRooms with the local relay and real worker"]
    async fn real_worker_connects_publishes_and_restarts() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build/native");
        let port = std::env::var("SOSO_TEST_RELAY_PORT")
            .unwrap()
            .parse::<u16>()
            .unwrap();
        let rooms = Rooms::new(&root);
        let (send, mut events) = mpsc::unbounded_channel();
        let publish: Publisher = Arc::new(move |session| {
            let _ = send.send(session);
        });
        for _ in 0..2 {
            let input = json!({"op":"create","payload":{"mode":"relay","relay":format!("ws://127.0.0.1:{port}/"),"displayName":"IPC host","name":"IPC room"}});
            let created = rooms.dispatch(input, publish.clone()).await.unwrap();
            assert_eq!(created["role"], "host");
            tokio::time::timeout(Duration::from_secs(5), async {
                while events.recv().await.unwrap()["status"] != "connected" {}
            })
            .await
            .unwrap();
            assert_eq!(
                rooms
                    .dispatch(json!({"op":"leave"}), publish.clone())
                    .await
                    .unwrap()["status"],
                "idle"
            );
            rooms.stop();
        }
    }

    #[tokio::test]
    async fn cancel_during_connect_invalidates_the_worker_and_releases_all_waiters() {
        let rooms = Rooms::new(Path::new("."));
        let (tx, _rx) = mpsc::channel(QUEUE_LIMIT);
        let publish: Publisher =
            Arc::new(|_| panic!("intentional stop must not publish stale events"));
        let worker = Arc::new(Worker {
            state: Mutex::default(),
            requests: tx,
            publish: publish.clone(),
            shutdown: Notify::new(),
        });
        *rooms.worker.lock().unwrap() = Some(worker.clone());
        let first = worker.submit("join", &Value::Null).unwrap();
        let second = worker.submit("status", &Value::Null).unwrap();
        assert!(worker.connecting());
        assert_eq!(
            rooms
                .dispatch(json!({"op":"leave"}), publish.clone())
                .await
                .unwrap()["status"],
            "idle"
        );
        for task in [first, second] {
            assert_eq!(task.await.unwrap().unwrap_err(), "connection_lost");
        }
        worker.stop("late_exit", true);
        assert!(worker.stopped());
        assert!(rooms
            .dispatch(json!({"op":"unknown"}), publish.clone())
            .await
            .is_err());
        assert!(rooms
            .dispatch(
                json!({"op":"create","payload":"a".repeat(REQUEST_LIMIT)}),
                publish.clone()
            )
            .await
            .is_err());
        assert_eq!(
            rooms
                .dispatch(json!({"op":"status"}), publish)
                .await
                .unwrap()["status"],
            "idle"
        );
    }
    #[tokio::test]
    async fn timeout_rejects_the_whole_queue_and_publishes_once() {
        let (tx, _rx) = mpsc::channel(QUEUE_LIMIT);
        let events = Arc::new(Mutex::new(Vec::new()));
        let out = events.clone();
        let worker = Worker {
            state: Mutex::default(),
            requests: tx,
            publish: Arc::new(move |v| out.lock().unwrap().push(v)),
            shutdown: Notify::new(),
        };
        let mut waiting = Vec::new();
        for _ in 0..QUEUE_LIMIT {
            waiting.push(worker.submit("pulse", &Value::Null).unwrap());
        }
        assert!(worker.submit("status", &Value::Null).is_err());
        worker.stop("native_rooms_timeout", true);
        worker.stop("connection_lost", true);
        for task in waiting {
            assert_eq!(task.await.unwrap().unwrap_err(), "native_rooms_timeout");
        }
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["status"], "idle");
    }
}
