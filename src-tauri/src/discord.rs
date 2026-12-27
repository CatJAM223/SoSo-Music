use crate::listen::activity_link;
use serde_json::{json, Value};
use std::{
    io,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::watch,
    time::{sleep, timeout},
};
use uuid::Uuid;

const CLIENT_ID: &str = "1540547099156947054";
const RETRY: Duration = Duration::from_secs(8);
const MAX_FRAME: usize = 64 * 1024;

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

#[derive(Clone)]
struct State {
    enabled: bool,
    playback: Option<(Value, Instant)>,
    direct: bool,
    origin: Option<String>,
}

pub struct Presence(watch::Sender<State>);

impl Presence {
    pub fn start() -> Self {
        let (sender, receiver) = watch::channel(State {
            enabled: true,
            playback: None,
            direct: false,
            origin: None,
        });
        tauri::async_runtime::spawn(run(receiver));
        Self(sender)
    }

    pub fn configure(&self, origin: Option<String>, direct: bool) {
        self.0.send_modify(|state| {
            state.direct = direct;
            state.origin = origin;
        });
    }

    pub fn update(&self, value: &Value) {
        if !value.is_object() {
            return;
        }
        let mut activity = json!({});
        for key in ["title", "artist", "album", "coverUrl", "trackId", "source"] {
            if let Some(value) = value[key].as_str() {
                activity[key] = json!(value
                    .chars()
                    .take(if key == "coverUrl" { 1024 } else { 160 })
                    .collect::<String>());
            }
        }
        if value["trackId"].is_u64() {
            activity["trackId"] = value["trackId"].clone();
        }
        for key in ["currentTime", "duration", "isPlaying"] {
            activity[key] = value[key].clone();
        }
        self.0.send_if_modified(|state| {
            if state.enabled {
                state.playback = Some((activity, Instant::now()));
            }
            state.enabled
        });
    }

    pub fn clear(&self) {
        self.0
            .send_if_modified(|state| state.playback.take().is_some());
    }

    pub fn toggle(&self, enabled: bool) {
        self.0.send_modify(|state| {
            state.enabled = enabled;
            if !enabled {
                state.playback = None;
            }
        });
    }
}

#[cfg(windows)]
async fn connect(index: usize) -> io::Result<Box<dyn Stream>> {
    let path = format!(r"\\.\pipe\discord-ipc-{index}");
    Ok(Box::new(
        tokio::net::windows::named_pipe::ClientOptions::new().open(path)?,
    ))
}

#[cfg(unix)]
async fn connect(index: usize) -> io::Result<Box<dyn Stream>> {
    let prefix = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"]
        .into_iter()
        .filter_map(std::env::var_os)
        .find(|value| !value.is_empty())
        .unwrap_or_else(|| "/tmp".into());
    let path = std::path::PathBuf::from(prefix).join(format!("discord-ipc-{index}"));
    Ok(Box::new(tokio::net::UnixStream::connect(path).await?))
}

struct Ipc {
    stream: Box<dyn Stream>,
    bytes: Vec<u8>,
}

impl Ipc {
    async fn new(stream: Box<dyn Stream>) -> io::Result<Self> {
        let mut ipc = Self {
            stream,
            bytes: Vec::new(),
        };
        ipc.write(
            0,
            &serde_json::to_vec(&json!({"v": 1, "client_id": CLIENT_ID}))?,
        )
        .await?;
        loop {
            if let Some(value) = ipc.message().await? {
                if value["cmd"] == "DISPATCH" && value["evt"] == "READY" {
                    return Ok(ipc);
                }
            }
        }
    }

    async fn write(&mut self, opcode: u32, payload: &[u8]) -> io::Result<()> {
        let mut packet = Vec::with_capacity(8 + payload.len());
        packet.extend(opcode.to_le_bytes());
        packet.extend((payload.len() as u32).to_le_bytes());
        packet.extend(payload);
        timeout(Duration::from_secs(2), self.stream.write_all(&packet)).await??;
        Ok(())
    }

    async fn frame(&mut self) -> io::Result<(u32, Vec<u8>)> {
        loop {
            if self.bytes.len() >= 8 {
                let opcode = u32::from_le_bytes(self.bytes[..4].try_into().unwrap());
                let length = u32::from_le_bytes(self.bytes[4..8].try_into().unwrap()) as usize;
                if length > MAX_FRAME {
                    return Err(io::Error::other("Invalid Discord IPC frame"));
                }
                if self.bytes.len() >= length + 8 {
                    let packet: Vec<_> = self.bytes.drain(..length + 8).collect();
                    return Ok((opcode, packet[8..].to_vec()));
                }
            }
            let mut chunk = [0; 4096];
            let count = self.stream.read(&mut chunk).await?;
            if count == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            self.bytes.extend_from_slice(&chunk[..count]);
        }
    }

    async fn message(&mut self) -> io::Result<Option<Value>> {
        let (opcode, message) = self.frame().await?;
        self.accept(opcode, message).await
    }

    async fn accept(&mut self, opcode: u32, message: Vec<u8>) -> io::Result<Option<Value>> {
        match opcode {
            1 => Ok(serde_json::from_slice(&message).ok()),
            2 => Err(io::ErrorKind::ConnectionAborted.into()),
            3 => {
                self.write(4, &message).await?;
                Ok(None)
            }
            _ => Ok(None),
        }
    }

    async fn publish(&mut self, activity: Value) -> io::Result<()> {
        self.write(1, &serde_json::to_vec(&json!({ "cmd": "SET_ACTIVITY",
            "args": {"pid": std::process::id(), "activity": activity}, "nonce": Uuid::new_v4().simple().to_string(),
        }))?).await
    }
}

async fn open() -> io::Result<Ipc> {
    for index in 0..10 {
        if let Ok(stream) = connect(index).await {
            if let Ok(Ok(ipc)) = timeout(Duration::from_secs(2), Ipc::new(stream)).await {
                return Ok(ipc);
            }
        }
    }
    Err(io::ErrorKind::NotFound.into())
}

async fn run(mut state: watch::Receiver<State>) {
    loop {
        let active = state.borrow_and_update().playback.is_some();
        if !active {
            if state.changed().await.is_err() {
                return;
            }
            continue;
        }
        if let Ok(Ok(mut ipc)) = timeout(Duration::from_secs(4), open()).await {
            let _ = publish_updates(&mut ipc, &mut state).await;
        }
        let active = state.borrow().playback.is_some();
        if active {
            sleep(RETRY).await;
        }
    }
}

async fn publish_updates(ipc: &mut Ipc, state: &mut watch::Receiver<State>) -> io::Result<()> {
    loop {
        let next = state.borrow_and_update().clone();
        let (activity, playing) =
            next.playback
                .as_ref()
                .map_or((Value::Null, false), |(data, started)| {
                    payload(
                        data,
                        started.elapsed().as_secs_f64(),
                        next.direct,
                        next.origin.as_deref(),
                    )
                });
        ipc.publish(activity).await?;
        if !next.enabled {
            return Ok(());
        }
        let tick = tokio::time::sleep(Duration::from_secs(5));
        tokio::pin!(tick);
        loop {
            tokio::select! {
                state = state.changed() => {
                    state.map_err(|_| io::ErrorKind::BrokenPipe)?;
                    break;
                }
                _ = &mut tick, if playing => break,
                packet = ipc.frame() => {
                    let (opcode, message) = packet?;
                    ipc.accept(opcode, message).await?;
                }
            }
        }
    }
}

fn payload(data: &Value, elapsed: f64, direct: bool, origin: Option<&str>) -> (Value, bool) {
    let string = |key: &str, fallback| {
        data[key]
            .as_str()
            .filter(|value| !value.is_empty())
            .unwrap_or(fallback)
    };
    let duration = data["duration"]
        .as_f64()
        .filter(|value| *value > 0.0)
        .unwrap_or(180.0);
    let playing = data["isPlaying"] == true;
    let position = (data["currentTime"].as_f64().unwrap_or_default()
        + if playing { elapsed } else { 0.0 })
    .clamp(0.0, duration);
    let time = |value: f64| {
        format!(
            "{}:{:02}",
            (value.floor() as u64) / 60,
            (value.floor() as u64) % 60
        )
    };
    let dot = (position / duration * 10.0).round().clamp(0.0, 10.0) as usize;
    let progress = if playing {
        format!("{}🔘{}", "━".repeat(dot), "─".repeat(10 - dot))
    } else {
        "⏸ Пауза".into()
    };
    let artwork = string("coverUrl", "");
    let mut activity = json!({
        "details": format!("{} ({} / {})", string("title", "Трек").chars().take(80).collect::<String>(), time(position), time(duration)),
        "state": format!("{}  ·  {progress}", string("artist", "SoSo Music").chars().take(80).collect::<String>()),
        "assets": {
            "large_image": if artwork.starts_with("http://") || artwork.starts_with("https://") { artwork } else { "https://images.unsplash.com/photo-1511671782779-c97d3d27a1d4?w=500" },
            "large_text": string("album", "SoSo Music Desktop"),
            "small_image": if playing { "https://cdn-icons-png.flaticon.com/512/0/375.png" } else { "https://cdn-icons-png.flaticon.com/512/16/16427.png" },
            "small_text": if playing { "Воспроизводится" } else { "Пауза" },
        }
    });
    if let Some(url) = activity_link(data, direct, origin) {
        activity["buttons"] = json!([{ "label": "Слушать в SoSo Music", "url": url }]);
    }
    if playing {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as f64;
        let start = (now - position * 1000.0).round();
        activity["timestamps"] =
            json!({ "start": start as i64, "end": (start + duration * 1000.0).round() as i64 });
    }
    (activity, playing && position < duration)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn handshake_and_presence_match_discord_frames() {
        let (client, server) = tokio::io::duplex(MAX_FRAME);
        let mock = tokio::spawn(async move {
            let mut server = Ipc {
                stream: Box::new(server),
                bytes: Vec::new(),
            };
            let (opcode, message) = server.frame().await.unwrap();
            assert_eq!(opcode, 0);
            assert_eq!(
                serde_json::from_slice::<Value>(&message).unwrap()["client_id"],
                CLIENT_ID
            );
            server
                .write(1, br#"{"cmd":"DISPATCH","evt":"READY"}"#)
                .await
                .unwrap();
            let command = server.message().await.unwrap().unwrap();
            assert_eq!(command["cmd"], "SET_ACTIVITY");
            assert_eq!(command["args"]["activity"]["details"], "Тест (0:42 / 1:30)");
            assert!(command["args"]["activity"]["buttons"][0]["url"]
                .as_str()
                .unwrap()
                .starts_with("sosomusic://listen?"));
            let command = server.message().await.unwrap().unwrap();
            assert!(command["args"]["activity"].is_null());
        });
        let mut ipc = Ipc::new(Box::new(client)).await.unwrap();
        let (activity, playing) = payload(
            &json!({"title":"Тест","trackId":"sc_1","source":"soundcloud","duration":90,"currentTime":42,"isPlaying":true}),
            0.0,
            true,
            None,
        );
        assert!(playing);
        ipc.publish(activity).await.unwrap();
        ipc.publish(Value::Null).await.unwrap();
        mock.await.unwrap();
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[test]
    fn activity_bounds_progress_and_buttons_and_hides_bad_ids() {
        let mut track = json!({"trackId":"yt_W0LiTBNjJ_o","source":"youtube","title":"Я".repeat(250),"artist":"Artist","isPlaying":true,"duration":120,"currentTime":59});
        let (playing, more) = payload(&track, 1.0, true, None);
        assert!(more);
        assert!(playing["details"]
            .as_str()
            .unwrap()
            .ends_with("(1:00 / 2:00)"));
        assert!(playing["details"].as_str().unwrap().chars().count() < 100);
        assert!(playing["state"].as_str().unwrap().contains("━━━━━🔘"));
        assert!(playing["buttons"][0]["url"]
            .as_str()
            .unwrap()
            .starts_with("sosomusic://listen"));
        assert!(playing["timestamps"]["start"].is_number());
        let (end, more) = payload(&track, 999.0, false, None);
        assert!(!more);
        assert!(end["buttons"].is_null());
        track["isPlaying"] = json!(false);
        track["trackId"] = json!("bad");
        let (paused, more) = payload(&track, 1.0, true, None);
        assert!(!more);
        assert!(paused["timestamps"].is_null() && paused["buttons"].is_null());
    }

    #[tokio::test]
    async fn fragmented_and_coalesced_frames_are_read_once() {
        use tokio::io::AsyncWriteExt;
        let (left, mut right) = tokio::io::duplex(128);
        let mut ipc = Ipc {
            stream: Box::new(left),
            bytes: Vec::new(),
        };
        let frame = [
            1u32.to_le_bytes().as_slice(),
            2u32.to_le_bytes().as_slice(),
            b"{}",
        ]
        .concat();
        let writer = tokio::spawn(async move {
            right.write_all(&frame[..3]).await.unwrap();
            tokio::task::yield_now().await;
            right
                .write_all(&[&frame[3..], &frame].concat())
                .await
                .unwrap();
        });
        for _ in 0..2 {
            let (op, body) = ipc.frame().await.unwrap();
            assert_eq!(op, 1);
            assert_eq!(body, b"{}");
        }
        writer.await.unwrap();
    }
}
