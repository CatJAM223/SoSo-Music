use crate::{
    desktop::{restore, MAIN},
    library::LibraryHost,
    runtime::emit,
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
mod tls;

const IDLE: Duration = Duration::from_secs(600);
const MAX_IMPORT_BYTES: usize = 15 * 1024 * 1024;

struct Session {
    code: String,
    fingerprint: String,
    addresses: Vec<String>,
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
struct Server<H: TransferHost = AppHandle> {
    app: H,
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
        let addresses: Vec<_> = if_addrs::get_if_addrs()?
            .into_iter()
            .filter_map(|interface| match interface.ip() {
                std::net::IpAddr::V4(ip) if ip.is_private() => Some(ip.to_string()),
                _ => None,
            })
            .collect();
        if addresses.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::AddrNotAvailable,
                "Адрес локальной сети не найден.",
            ));
        }
        let identity = tls::Identity::new(&addresses)?;
        let listener = std::net::TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let listener = TcpListener::from_std(listener)?;
        let session = Arc::new(Session {
            port,
            code: Uuid::new_v4().simple().to_string(),
            fingerprint: identity.fingerprint.clone(),
            addresses,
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
            .fallback(transfer::<AppHandle>)
            .with_state(server.clone());
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                _ = identity.serve(listener, service) => {}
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

impl Session {
    fn status(&self) -> Value {
        let addresses: Vec<_> = self
            .addresses
            .iter()
            .map(|ip| format!("https://{ip}:{}", self.port))
            .collect();
        json!({"active": true, "addresses": addresses, "code": self.code,
            "fingerprint": self.fingerprint, "port": self.port})
    }
}

// Only the desktop host touches windows or changes the live library.
trait TransferHost: Clone + Send + Sync + 'static {
    fn has_main(&self) -> bool;
    fn show_request(&self, request: Value);
    fn export_library(&self) -> impl std::future::Future<Output = Result<Value, String>> + Send;
    fn import_library(
        &self,
        payload: Value,
    ) -> impl std::future::Future<Output = Result<Value, String>> + Send;
}
impl TransferHost for AppHandle {
    fn has_main(&self) -> bool {
        self.get_webview_window(MAIN).is_some()
    }
    fn show_request(&self, request: Value) {
        if !request.is_null() {
            restore(self);
        }
        emit(self, MAIN, "sync:importRequest", json!([request]));
    }
    async fn export_library(&self) -> Result<Value, String> {
        self.state::<LibraryHost>().export().await
    }
    async fn import_library(&self, payload: Value) -> Result<Value, String> {
        let result = self.state::<LibraryHost>().import(self, payload).await?;
        if result["success"] == true {
            emit(self, MAIN, "sync:imported", json!([]));
        }
        Ok(result)
    }
}

impl<H: TransferHost> Server<H> {
    async fn idle(&self) {
        loop {
            let deadline = *self.session.deadline.lock().unwrap();
            tokio::select! {
                _ = self.session.cancel.cancelled() => return,
                _ = sleep_until(deadline) => {}
            }
            if *self.session.deadline.lock().unwrap() <= Instant::now() {
                self.lan.stop_if_current(&self.session);
            }
        }
    }

    async fn confirm(&self, request: Value) -> bool {
        let id = request["id"].as_str().unwrap_or_default().to_owned();
        if !self.app.has_main() {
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
            self.app.show_request(request);
        }
        let _cleanup = ApprovalGuard { server: self, id };
        tokio::select! {
            answer = timeout(Duration::from_secs(60), reply) => matches!(answer, Ok(Ok(true))),
            _ = self.session.cancel.cancelled() => false,
        }
    }
}

struct ApprovalGuard<'a, H: TransferHost> {
    server: &'a Server<H>,
    id: String,
}

impl<H: TransferHost> Drop for ApprovalGuard<'_, H> {
    fn drop(&mut self) {
        let mut slot = self.server.lan.approval.lock().unwrap();
        if slot
            .as_ref()
            .is_none_or(|approval| approval.request["id"] == self.id)
        {
            slot.take();
            self.server.app.show_request(Value::Null);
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

fn summary(payload: &Value, peer: SocketAddr, direction: &str) -> Value {
    let count = |field: &str| payload["data"][field].as_array().map_or(0, Vec::len);
    json!({ "id": Uuid::new_v4().to_string(), "address": peer.ip().to_string(), "direction": direction,
        "tracks": count("liked_tracks"), "playlists": count("playlists"),
        "albums": count("saved_albums"), "artists": count("followed_artists") })
}

async fn transfer<H: TransferHost>(
    State(server): State<Server<H>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    let code = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let code = code.strip_prefix("Bearer ").unwrap_or_default();
    if server.session.cancel.is_cancelled()
        || !bool::from(code.as_bytes().ct_eq(server.session.code.as_bytes()))
    {
        return rejected(StatusCode::UNAUTHORIZED, "Неверный код сопряжения.");
    }
    *server.session.deadline.lock().unwrap() = Instant::now() + IDLE;
    if request.uri().path_and_query().map(|value| value.as_str()) != Some("/library") {
        return response(StatusCode::NOT_FOUND, json!({"success":false}));
    }
    let exporting = request.method() == Method::GET;
    if !exporting && request.method() != Method::POST {
        return response(StatusCode::METHOD_NOT_ALLOWED, json!({"success":false}));
    }
    let Ok(_receiving) = server.session.receiving.try_lock() else {
        return rejected(
            StatusCode::CONFLICT,
            "На ПК уже ожидается подтверждение другого переноса.",
        );
    };
    if exporting {
        let Ok(mut result) = server.app.export_library().await else {
            return response(StatusCode::INTERNAL_SERVER_ERROR, json!({"success":false}));
        };
        if result["success"] != true {
            return rejected(StatusCode::BAD_REQUEST, "Не удалось подготовить медиатеку.");
        }
        let payload = result["payload"].take();
        if !server.confirm(summary(&payload, peer, "export")).await
            || server.session.cancel.is_cancelled()
        {
            return rejected(StatusCode::FORBIDDEN, "Отправка медиатеки не подтверждена.");
        }
        return response(StatusCode::OK, payload);
    }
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
    if !server.confirm(summary(&payload, peer, "import")).await
        || server.session.cancel.is_cancelled()
    {
        return rejected(
            StatusCode::FORBIDDEN,
            "Приём медиатеки не подтверждён на ПК. Отправьте её снова, когда будете готовы.",
        );
    }
    match server.app.import_library(payload).await {
        Ok(result) if result["success"] == true => response(StatusCode::OK, result),
        Ok(result) => response(StatusCode::BAD_REQUEST, result),
        Err(_) => response(StatusCode::INTERNAL_SERVER_ERROR, json!({"success":false})),
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;

    #[derive(Clone, Default)]
    struct Host(Arc<Mutex<Vec<Value>>>);
    impl TransferHost for Host {
        fn has_main(&self) -> bool {
            true
        }
        fn show_request(&self, _: Value) {}
        async fn export_library(&self) -> Result<Value, String> {
            Ok(json!({"success":true,"payload":{"app":"SoSo Music","data":{"liked_tracks":[{}]}}}))
        }
        async fn import_library(&self, payload: Value) -> Result<Value, String> {
            self.0.lock().unwrap().push(payload);
            Ok(json!({"success":true}))
        }
    }

    fn server() -> Server<Host> {
        let session = Arc::new(Session {
            port: 1234,
            addresses: vec!["127.0.0.1".into()],
            fingerprint: "fixture".into(),
            code: "example".into(),
            deadline: Mutex::new(Instant::now() + IDLE),
            cancel: CancellationToken::new(),
            receiving: Default::default(),
        });
        let lan = Lan::default();
        *lan.session.lock().unwrap() = Some(session.clone());
        Server {
            app: Host::default(),
            lan,
            session,
        }
    }
    async fn send(server: Server<Host>, method: Method, code: &str) -> StatusCode {
        let request = Request::builder()
            .method(method)
            .uri("/library")
            .header(header::AUTHORIZATION, format!("Bearer {code}"))
            .body(axum::body::Body::from(
                json!({"app":"SoSo Music","data":{"playlists":[{}]}}).to_string(),
            ))
            .unwrap();
        transfer(
            State(server),
            ConnectInfo("127.0.0.1:123".parse().unwrap()),
            request,
        )
        .await
        .status()
    }
    async fn pending(lan: &Lan) -> String {
        timeout(Duration::from_secs(2), async {
            loop {
                if let Some(id) = lan.pending()["id"].as_str() {
                    return id.to_owned();
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn neither_transfer_direction_can_bypass_consent() {
        let s = server();
        for method in [Method::GET, Method::POST] {
            assert_eq!(
                send(s.clone(), method.clone(), "other").await,
                StatusCode::UNAUTHORIZED
            );
            for allowed in [false, true] {
                let request = tokio::spawn(send(s.clone(), method.clone(), "example"));
                let id = pending(&s.lan).await;
                assert!(!s.lan.respond("wrong", true));
                assert_eq!(
                    send(s.clone(), Method::POST, "example").await,
                    StatusCode::CONFLICT
                );
                assert!(s.app.0.lock().unwrap().is_empty());
                assert!(s.lan.respond(&id, allowed));
                assert!(!s.lan.respond(&id, true));
                assert_eq!(
                    request.await.unwrap(),
                    if allowed {
                        StatusCode::OK
                    } else {
                        StatusCode::FORBIDDEN
                    }
                );
            }
        }
        assert_eq!(s.app.0.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn cancellation_drops_pending_requests_and_stale_stop_does_not_cancel_new_session() {
        let s = server();
        for stop in [false, true] {
            let task = tokio::spawn(send(s.clone(), Method::POST, "example"));
            let id = pending(&s.lan).await;
            if stop {
                s.lan.stop();
            } else {
                s.lan.cancel_approval();
            }
            assert_eq!(task.await.unwrap(), StatusCode::FORBIDDEN);
            assert!(!s.lan.respond(&id, true));
        }
        assert!(s.app.0.lock().unwrap().is_empty());
        assert_eq!(s.lan.status()["active"], false);
        let next = server();
        next.lan.stop_if_current(&s.session);
        assert_eq!(next.lan.status()["active"], true);
    }
}
