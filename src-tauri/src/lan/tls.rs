use axum::{extract::ConnectInfo, Extension, Router};
use hyper::server::conn::http1;
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig};
use sha2::{Digest, Sha256};
use std::{io, net::IpAddr, sync::Arc, time::Duration};
use tokio::{net::TcpListener, task::JoinSet, time::timeout};
use tokio_rustls::TlsAcceptor;

pub(super) struct Identity {
    pub fingerprint: String,
    acceptor: TlsAcceptor,
    #[cfg(test)]
    cert: rustls::pki_types::CertificateDer<'static>,
}

impl Identity {
    pub fn new(addresses: &[String]) -> io::Result<Self> {
        let pair =
            rcgen::generate_simple_self_signed(addresses.to_vec()).map_err(io::Error::other)?;
        let der = pair.cert.der().clone();
        let fingerprint = Sha256::digest(der.as_ref())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let key = PrivatePkcs8KeyDer::from(pair.signing_key.serialize_der());
        let config = ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![der.clone()], key.into())
            .map_err(io::Error::other)?;
        Ok(Self {
            fingerprint,
            acceptor: TlsAcceptor::from(Arc::new(config)),
            #[cfg(test)]
            cert: der,
        })
    }

    // Dropping the server drops the JoinSet, including any pending handshakes.
    pub async fn serve(self, listener: TcpListener, router: Router) -> io::Result<()> {
        let mut connections = JoinSet::new();
        loop {
            tokio::select! {
                _ = connections.join_next(), if !connections.is_empty() => {}
                result = listener.accept(), if connections.len() < 12 => {
                    let (stream, peer) = result?;
                    if !matches!(peer.ip(), IpAddr::V4(ip) if ip.is_private() || ip.is_loopback()) {
                        continue;
                    }
                    let acceptor = self.acceptor.clone();
                    let service = router.clone().layer(Extension(ConnectInfo(peer)));
                    connections.spawn(async move {
                        let Ok(Ok(stream)) = timeout(Duration::from_secs(5), acceptor.accept(stream)).await else {return};
                        let connection = http1::Builder::new()
                            .keep_alive(false)
                            .serve_connection(TokioIo::new(stream), TowerToHyperService::new(service));
                        let _ = timeout(Duration::from_secs(150), connection).await;
                    });
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::{ClientConfig, RootCertStore};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;
    use tokio_rustls::TlsConnector;

    fn client(identity: &Identity) -> TlsConnector {
        let mut roots = RootCertStore::empty();
        roots.add(identity.cert.clone()).unwrap();
        let config = ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();
        TlsConnector::from(Arc::new(config))
    }

    #[tokio::test]
    async fn encrypted_transfer_rejects_plaintext_and_previous_session() {
        let addresses = ["127.0.0.1".to_string()];
        let current = Identity::new(&addresses).unwrap();
        let old = Identity::new(&addresses).unwrap();
        assert_eq!(current.fingerprint.len(), 64);
        assert_ne!(old.fingerprint, current.fingerprint);
        let trusted = client(&current);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = Router::new().route("/library", axum::routing::get(|| async { "fixture" }));
        let server = tokio::spawn(current.serve(listener, router));
        let request = b"GET /library HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
        let mut plain = TcpStream::connect(addr).await.unwrap();
        plain.write_all(request).await.unwrap();
        let mut data = Vec::new();
        let _ = timeout(Duration::from_secs(8), plain.read_to_end(&mut data))
            .await
            .unwrap();
        assert!(!data.starts_with(b"HTTP/"));
        let name = rustls::pki_types::ServerName::try_from("127.0.0.1").unwrap();
        assert!(client(&old)
            .connect(name.clone(), TcpStream::connect(addr).await.unwrap())
            .await
            .is_err());
        let mut stream = trusted
            .connect(name, TcpStream::connect(addr).await.unwrap())
            .await
            .unwrap();
        stream.write_all(request).await.unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.unwrap();
        assert!(reply.ends_with("fixture"));
        server.abort();
    }
}
