//! TLS and WebSocket transport for native Hublink sessions. Verify the
//! transport before sending any HTTP bytes. Device identity still comes
//! exclusively from the subsequent Noise handshake.
mod tls;
mod wire;
use std::{net::SocketAddr, sync::Arc, time::Duration};
pub use tls::Trust;
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{mpsc, Semaphore},
    task::JoinSet,
    time::timeout,
};
use tokio_rustls::{TlsAcceptor, TlsConnector};
use tokio_tungstenite::{
    accept_hdr_async_with_config, client_async_with_config,
    tungstenite::{
        client::IntoClientRequest,
        handshake::server::{ErrorResponse, Request, Response},
        http::{HeaderName, HeaderValue, StatusCode},
        protocol::WebSocketConfig,
    },
};
use tokio_util::sync::CancellationToken;
pub use wire::Connected;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_message: usize,
    pub high: usize,
    pub low: usize,
    pub timeout: Duration,
}
impl Limits {
    fn websocket(&self) -> WebSocketConfig {
        WebSocketConfig::default()
            .read_buffer_size(16 << 10)
            .write_buffer_size(0)
            .max_frame_size(Some(self.max_message))
            .max_message_size(Some(self.max_message))
    }
}

pub struct Client {
    pub url: String,
    pub trust: Trust,
    pub server_name: Option<String>,
    pub headers: Vec<(String, String)>,
    pub limits: Limits,
}
pub async fn connect(client: Client) -> Result<Connected> {
    wire::check(&client.limits)?;
    timeout(client.limits.timeout, async move {
        let mut request = client.url.into_client_request()?;
        let uri = request.uri();
        if uri.scheme_str() != Some("wss") {
            return Err("insecure_scheme".into());
        }
        let name = uri
            .host()
            .ok_or("invalid_config")?
            .trim_matches(['[', ']'])
            .to_owned();
        let port = uri.port_u16().unwrap_or(443);
        let remote_name = client
            .server_name
            .unwrap_or_else(|| name.clone())
            .try_into()?;
        let pin = match &client.trust {
            Trust::System { pin, .. } => *pin,
            _ => None,
        };
        let connector = TlsConnector::from(Arc::new(
            tokio::task::spawn_blocking(move || tls::client(client.trust)).await??,
        ));
        let stream = TcpStream::connect((name.as_str(), port)).await?;
        let remote = stream.peer_addr()?;
        stream.set_nodelay(true)?;
        let stream = connector.connect(remote_name, stream).await?;
        if let Some(pin) = pin {
            tls::additional_pin(stream.get_ref().1, &pin)?;
        }
        for (name, value) in client.headers {
            let name = HeaderName::from_bytes(name.as_bytes())?;
            if request.headers().contains_key(&name) || name.as_str().starts_with("sec-websocket-")
            {
                return Err("invalid_config".into());
            }
            request
                .headers_mut()
                .insert(name, HeaderValue::from_str(&value)?);
        }
        let (socket, _) =
            client_async_with_config(request, stream, Some(client.limits.websocket())).await?;
        Ok(wire::attach(
            socket,
            client.limits,
            remote,
            CancellationToken::new(),
            None,
        ))
    })
    .await?
}

pub struct Server {
    pub address: SocketAddr,
    pub incoming: mpsc::Receiver<Connected>,
    pub stop: CancellationToken,
    finished: tokio::sync::oneshot::Receiver<()>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}
impl Server {
    pub async fn close(&mut self) {
        self.stop.cancel();
        self.incoming.close();
        let _ = (&mut self.finished).await;
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct Listen {
    pub host: String,
    pub port: u16,
    pub path: String,
    pub cert: Vec<u8>,
    pub key: Vec<u8>,
    pub max_connections: usize,
    pub limits: Limits,
}

impl Drop for Listen {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.key.zeroize();
    }
}

fn check_path(
    path: &str,
    req: &Request,
    response: Response,
) -> std::result::Result<Response, ErrorResponse> {
    if req.uri().path() != path {
        let mut error = ErrorResponse::new(None);
        *error.status_mut() = StatusCode::NOT_FOUND;
        return Err(error);
    }
    Ok(response)
}

fn is_transient_accept_error(err: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    if matches!(
        err.kind(),
        ErrorKind::ConnectionAborted
            | ErrorKind::ConnectionReset
            | ErrorKind::ConnectionRefused
            | ErrorKind::Interrupted
            | ErrorKind::WouldBlock
            | ErrorKind::TimedOut
            | ErrorKind::OutOfMemory
    ) {
        return true;
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    if matches!(
        err.raw_os_error(),
        Some(23 | 24 | 71 | 100 | 101 | 105 | 112 | 113)
    ) {
        return true;
    }
    #[cfg(target_os = "macos")]
    if matches!(
        err.raw_os_error(),
        Some(23 | 24 | 50 | 51 | 55 | 64 | 65 | 100)
    ) {
        return true;
    }
    #[cfg(all(
        unix,
        not(any(target_os = "linux", target_os = "android", target_os = "macos"))
    ))]
    if matches!(err.raw_os_error(), Some(23 | 24)) {
        return true;
    }
    #[cfg(windows)]
    if matches!(
        err.raw_os_error(),
        Some(10004 | 10024 | 10035 | 10053 | 10054 | 10055)
    ) {
        return true;
    }
    false
}

pub async fn listen(options: Listen) -> Result<Server> {
    let limits = options.limits;
    wire::check(&limits)?;
    if options.max_connections == 0
        || options.max_connections > 65536
        || !options.path.starts_with('/')
    {
        return Err("invalid_config".into());
    }
    let acceptor = TlsAcceptor::from(Arc::new(tls::server(&options.cert, &options.key)?));
    let listener = match TcpListener::bind((options.host.as_str(), options.port)).await {
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => return Err("EADDRINUSE".into()),
        other => other?,
    };
    let address = listener.local_addr()?;
    let (send, incoming) = mpsc::channel(options.max_connections);
    let slots = Arc::new(Semaphore::new(options.max_connections));
    let stop = CancellationToken::new();
    let token = stop.clone();
    let (done, finished) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let mut handshakes = JoinSet::new();
        loop {
            let (stream, remote) = tokio::select! {
                biased;
                _=token.cancelled()=>break,
                Some(_)=handshakes.join_next(), if !handshakes.is_empty()=>continue,
                result=listener.accept()=>match result {
                    Ok(pair)=>pair,
                    Err(err) if is_transient_accept_error(&err)=>{
                        tokio::select! {
                            biased;
                            _=token.cancelled()=>break,
                            _=tokio::time::sleep(Duration::from_millis(50))=>continue,
                        }
                    }
                    Err(_)=>break,
                },
            };
            // Incomplete TLS and HTTP handshakes count against the same
            // listener budget as authenticated sessions.
            let Ok(permit) = slots.clone().try_acquire_owned() else {
                continue;
            };
            let acceptor = acceptor.clone();
            let path = options.path.clone();
            let tx = send.clone();
            let close = token.clone();
            handshakes.spawn(async move {
                let handshake = async move {
                    stream.set_nodelay(true)?;
                    let stream = acceptor.accept(stream).await?;
                    let socket = accept_hdr_async_with_config(
                        stream,
                        move |req: &Request, res: Response| check_path(&path, req, res),
                        Some(limits.websocket()),
                    )
                    .await?;
                    let link = wire::attach(socket, limits, remote, close, Some(permit));
                    if let Err(e) = tx.send(link).await {
                        e.0.transport.sender.close("server_shutdown");
                    }
                    Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
                };
                let _ = timeout(limits.timeout, handshake).await;
            });
        }
        token.cancel();
        drop(listener);
        handshakes.shutdown().await;
        let _ = done.send(());
    });
    Ok(Server {
        address,
        incoming,
        stop,
        finished,
    })
}

#[cfg(test)]
mod tests {
    use super::is_transient_accept_error;
    use std::io::{Error, ErrorKind};

    #[test]
    fn classifies_transient_vs_fatal_accept_errors() {
        for kind in [
            ErrorKind::ConnectionAborted,
            ErrorKind::ConnectionReset,
            ErrorKind::ConnectionRefused,
            ErrorKind::Interrupted,
            ErrorKind::WouldBlock,
            ErrorKind::TimedOut,
            ErrorKind::OutOfMemory,
        ] {
            assert!(
                is_transient_accept_error(&Error::from(kind)),
                "expected {kind:?} to be transient"
            );
        }
        #[cfg(unix)]
        {
            // ENFILE (23) and EMFILE (24) on Unix
            assert!(is_transient_accept_error(&Error::from_raw_os_error(23)));
            assert!(is_transient_accept_error(&Error::from_raw_os_error(24)));
            // EBADF (9) and EINVAL (22) are fatal listener errors
            assert!(!is_transient_accept_error(&Error::from_raw_os_error(9)));
            assert!(!is_transient_accept_error(&Error::from_raw_os_error(22)));
        }
        assert!(!is_transient_accept_error(&Error::from(
            ErrorKind::InvalidInput
        )));
        assert!(!is_transient_accept_error(&Error::from(
            ErrorKind::PermissionDenied
        )));
    }
}
