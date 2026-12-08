use crate::{
    desktop::{restore, MAIN},
    runtime::{emit, Runtime},
};
use axum::{
    body::to_bytes,
    extract::{ConnectInfo, Request, State},
    http::{header, Method, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use serde_json::{json, Value};
use std::{
    io,
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Manager};
use tokio::{
    net::TcpListener,
    sync::oneshot,
    time::{sleep_until, timeout, Instant},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const IDLE: Duration = Duration::from_secs(600);
const MAX_IMPORT_BYTES: usize = 15 * 1024 * 1024;

struct Session {
    code: String,
    port: u16,
    cancel: CancellationToken,
    deadline: Mutex<Instant>,
    receiving: tokio::sync::Mutex<()>,
}

struct Approval {
    request: Value,
    result: oneshot::Sender<bool>,
}

#[derive(Clone, Default)]
pub struct Lan {
    session: Arc<Mutex<Option<Arc<Session>>>>,
    approval: Arc<Mutex<Option<Approval>>>,
}

#[derive(Clone)]
struct Server {
    app: AppHandle,
    lan: Lan,
    session: Arc<Session>,
}

impl Lan {
    pub fn status(&self) -> Value {
        self.session
            .lock()
            .unwrap()
            .as_ref()
            .map_or_else(inactive, |session| session.status())
    }

    pub fn start(&self, app: AppHandle) -> io::Result<Value> {
        let mut current = self.session.lock().unwrap();
        if let Some(session) = current.as_ref() {
            return Ok(session.status());
        }
        let listener = std::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let listener = TcpListener::from_std(listener)?;
        let session = Arc::new(Session {
            port,
            code: pairing_code().to_string(),
            cancel: CancellationToken::new(),
            deadline: Mutex::new(Instant::now() + IDLE),
            receiving: tokio::sync::Mutex::new(()),
        });
        let status = session.status();
        *current = Some(session.clone());
        let server = Server {
            app,
            lan: self.clone(),
            session,
        };
        let service = Router::new()
            .fallback(transfer)
            .with_state(server.clone())
            .into_make_service_with_connect_info::<SocketAddr>();
        tauri::async_runtime::spawn(async move {
            let serve = axum::serve(listener, service)
                .with_graceful_shutdown(server.session.cancel.clone().cancelled_owned());
            tokio::select! {
                _ = serve => {}
                _ = server.idle() => {}
            }
            server.lan.stop_if_current(&server.session);
        });
        Ok(status)
    }

    fn stop_if_current(&self, session: &Arc<Session>) {
        let mut current = self.session.lock().unwrap();
        if current
            .as_ref()
            .is_some_and(|active| Arc::ptr_eq(active, session))
        {
            session.cancel.cancel();
            current.take();
        }
    }

    pub fn stop(&self) -> Value {
        if let Some(session) = self.session.lock().unwrap().take() {
            session.cancel.cancel();
        }
        self.cancel_approval();
        inactive()
    }

    pub fn pending(&self) -> Value {
        self.approval
            .lock()
            .unwrap()
            .as_ref()
            .map(|approval| approval.request.clone())
            .unwrap_or_default()
    }

    pub fn respond(&self, id: &str, accepted: bool) -> bool {
        let mut approval = self.approval.lock().unwrap();
        if approval
            .as_ref()
            .is_some_and(|approval| approval.request["id"] == id)
        {
            return approval.take().unwrap().result.send(accepted).is_ok();
        }
        false
    }

    pub fn cancel_approval(&self) {
        self.approval.lock().unwrap().take();
    }
}

fn inactive() -> Value {
    json!({"active": false, "addresses": []})
}

fn pairing_code() -> u32 {
    const RANGE: u32 = 90_000_000;
    loop {
        let seed = Uuid::new_v4();
        let value = u32::from_be_bytes(seed.as_bytes()[..4].try_into().unwrap());
        if value < u32::MAX - u32::MAX % RANGE {
            return 10_000_000 + value % RANGE;
        }
    }
}

impl Session {
    fn status(&self) -> Value {
        let addresses: Vec<_> = if_addrs::get_if_addrs()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|interface| match interface.ip() {
                std::net::IpAddr::V4(address) if address.is_private() => {
                    Some(format!("http://{address}:{}", self.port))
                }
                _ => None,
            })
            .collect();
        json!({"active": true, "addresses": addresses, "code": self.code, "port": self.port})
    }
}

impl Server {
    async fn idle(&self) {
        loop {
            let deadline = *self.session.deadline.lock().unwrap();
            tokio::select! {
                _ = self.session.cancel.cancelled() => {
                    // Finish any pending rejection, then close idle sockets.
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    return;
                }
                _ = sleep_until(deadline) => {}
            }
            if *self.session.deadline.lock().unwrap() <= Instant::now() {
                self.lan.stop_if_current(&self.session);
            }
        }
    }

    async fn confirm(&self, request: Value) -> bool {
        let id = request["id"].as_str().unwrap_or_default().to_owned();
        if self.app.get_webview_window(MAIN).is_none() {
            return false;
        }
        let (result, reply) = oneshot::channel();
        {
            let mut slot = self.lan.approval.lock().unwrap();
            if slot.is_some() || self.session.cancel.is_cancelled() {
                return false;
            }
            *slot = Some(Approval {
                request: request.clone(),
                result,
            });
            restore(&self.app);
            emit(&self.app, MAIN, "sync:importRequest", json!([request]));
        }
        let _cleanup = ApprovalGuard { server: self, id };
        tokio::select! {
            answer = timeout(Duration::from_secs(60), reply) => matches!(answer, Ok(Ok(true))),
            _ = self.session.cancel.cancelled() => false,
        }
    }
}

struct ApprovalGuard<'a> {
    server: &'a Server,
    id: String,
}

impl Drop for ApprovalGuard<'_> {
    fn drop(&mut self) {
        let mut slot = self.server.lan.approval.lock().unwrap();
        if slot
            .as_ref()
            .is_none_or(|approval| approval.request["id"] == self.id)
        {
            slot.take();
            emit(&self.server.app, MAIN, "sync:importRequest", json!([null]));
        }
    }
}

fn response(code: StatusCode, payload: Value) -> Response {
    (
        code,
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
        ],
        payload.to_string(),
    )
        .into_response()
}

fn rejected(code: StatusCode, message: &str) -> Response {
    response(code, json!({"success": false, "message": message}))
}

async fn transfer(
    State(server): State<Server>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    let remote = peer.ip();
    if !(remote.is_loopback()
        || matches!(remote, std::net::IpAddr::V4(address) if address.is_private()))
    {
        return response(StatusCode::FORBIDDEN, json!({"success":false}));
    }
    let code = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let code = code.strip_prefix("Bearer ").unwrap_or(code);
    if server.session.cancel.is_cancelled()
        || !bool::from(code.as_bytes().ct_eq(server.session.code.as_bytes()))
    {
        return rejected(StatusCode::UNAUTHORIZED, "Неверный код сопряжения.");
    }
    *server.session.deadline.lock().unwrap() = Instant::now() + IDLE;
    if request.uri().path_and_query().map(|value| value.as_str()) != Some("/library") {
        return response(StatusCode::NOT_FOUND, json!({"success":false}));
    }
    let runtime = server.app.state::<Runtime>();
    if request.method() == Method::GET {
        return match runtime
            .request(MAIN, "internal:exportLibrary", vec![], vec![])
            .await
        {
            Ok(result) if result["success"] == true => {
                response(StatusCode::OK, result["payload"].clone())
            }
            Ok(result) => response(StatusCode::BAD_REQUEST, result),
            Err(_) => response(StatusCode::INTERNAL_SERVER_ERROR, json!({"success":false})),
        };
    }
    if request.method() != Method::POST {
        return response(StatusCode::METHOD_NOT_ALLOWED, json!({"success":false}));
    }
    let Ok(_receiving) = server.session.receiving.try_lock() else {
        return rejected(
            StatusCode::CONFLICT,
            "На ПК уже ожидается подтверждение другого переноса.",
        );
    };
    let bytes = tokio::select! {
        result = timeout(Duration::from_secs(60), to_bytes(request.into_body(), MAX_IMPORT_BYTES)) => result,
        _ = server.session.cancel.cancelled() => return rejected(StatusCode::FORBIDDEN, "Передача остановлена."),
    };
    let bytes = match bytes {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(_)) => return rejected(StatusCode::PAYLOAD_TOO_LARGE, "Данные слишком большие."),
        Err(_) => return rejected(StatusCode::BAD_REQUEST, "Ошибка при получении данных."),
    };
    let Ok(payload) = serde_json::from_slice::<Value>(&bytes) else {
        return rejected(StatusCode::BAD_REQUEST, "Ошибка при получении данных.");
    };
    if payload["app"] != "SoSo Music" || !payload["data"].is_object() {
        return rejected(StatusCode::BAD_REQUEST, "Некорректная медиатека.");
    }
    let count = |field: &str| payload["data"][field].as_array().map_or(0, Vec::len);
    let approval = json!({ "id": Uuid::new_v4().to_string(), "address": remote.to_string(),
        "tracks": count("liked_tracks"), "playlists": count("playlists"),
        "albums": count("saved_albums"), "artists": count("followed_artists") });
    if !server.confirm(approval).await || server.session.cancel.is_cancelled() {
        return rejected(
            StatusCode::FORBIDDEN,
            "Приём медиатеки не подтверждён на ПК. Отправьте её снова, когда будете готовы.",
        );
    }
    match runtime
        .request(MAIN, "internal:importLibrary", vec![payload], vec![])
        .await
    {
        Ok(result) if result["success"] == true => {
            emit(&server.app, MAIN, "sync:imported", json!([]));
            response(StatusCode::OK, result)
        }
        Ok(result) => response(StatusCode::BAD_REQUEST, result),
        Err(_) => response(StatusCode::INTERNAL_SERVER_ERROR, json!({"success":false})),
    }
}
