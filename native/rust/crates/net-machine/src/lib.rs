// The source session authorizes a single upgrade. Only an authenticated
// connection can be adopted by the node. No business call is replayed.
pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

use net_quic::{QuicSession, QuicStream};
use net_yamux::{YamuxSession, YamuxStream};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite};
pub async fn line(input: &mut (impl AsyncBufRead + Unpin)) -> Result<Vec<u8>> {
    let mut bytes = vec![];
    input.take(1 << 20).read_until(b'\n', &mut bytes).await?;
    if bytes.last() != Some(&b'\n') {
        return Err("invalid agent header".into());
    }
    Ok(bytes)
}

pub trait MachineStream: AsyncRead + AsyncWrite + Unpin + Send {
    #[cfg(unix)]
    fn abort(&mut self);
    #[cfg(unix)]
    fn bulk_window(&self);
}
impl MachineStream for YamuxStream {
    #[cfg(unix)]
    fn abort(&mut self) {
        self.reset();
    }
    #[cfg(unix)]
    fn bulk_window(&self) {
        self.grow_window(4 << 20);
    }
}
impl MachineStream for QuicStream {
    #[cfg(unix)]
    fn abort(&mut self) {
        self.reset_default();
    }
    #[cfg(unix)]
    fn bulk_window(&self) {} // QUIC's receive window is negotiated at connection time.
}
#[cfg(unix)]
pub type Stream = tokio::io::BufReader<Box<dyn MachineStream>>;

#[derive(Clone)]
pub enum Mux {
    Ssh(YamuxSession),
    Quic(QuicSession),
}
impl Mux {
    pub async fn accept_stream(&self) -> Result<Box<dyn MachineStream>> {
        match self {
            Self::Ssh(s) => Ok(Box::new(s.accept_stream().await?)),
            Self::Quic(s) => Ok(Box::new(s.accept_stream().await?)),
        }
    }
    pub async fn open_stream(&self) -> Result<Box<dyn MachineStream>> {
        match self {
            Self::Ssh(s) => Ok(Box::new(s.open_stream().await?)),
            Self::Quic(s) => Ok(Box::new(s.open_stream().await?)),
        }
    }
    pub async fn closed(&self) {
        match self {
            Self::Ssh(s) => {
                s.closed().await;
            }
            Self::Quic(s) => {
                s.closed().await;
            }
        }
    }
    pub fn close(&self) {
        match self {
            Self::Ssh(s) => s.close(),
            Self::Quic(s) => s.close_graceful("node disconnected"),
        }
    }
}

#[cfg(unix)]
pub use upgrade::{Offer, Offers};
#[cfg(unix)]
mod upgrade {
    use super::*;
    use net_quic::{parse_spki_sha256, ListenConfig, QuicIdentity, QuicListener};
    use serde_json::{json, Value};
    use std::{sync::Arc, time::Duration};
    use tokio::{
        io::AsyncWriteExt,
        sync::{mpsc, OwnedSemaphorePermit, Semaphore},
    };
    #[derive(Clone)]
    pub struct Offers {
        queue: mpsc::Sender<Offer>,
        available: Arc<Semaphore>,
    }
    pub struct Offer {
        listener: QuicListener,
        hello: Value,
        source: YamuxSession,
        _permit: OwnedSemaphorePermit,
    }
    impl Offer {
        pub async fn accept(self) -> Result<(Mux, Value)> {
            tokio::select! {
                biased;
                _ = self.source.closed()=>Err("upgrade source closed".into()),
                ready=self.listener.accept()=>Ok((Mux::Quic(ready?),self.hello)),
            }
        }
    }
    impl Offers {
        pub fn channel() -> (Self, mpsc::Receiver<Offer>) {
            let (queue, rx) = mpsc::channel(16);
            (
                Self {
                    queue,
                    available: Arc::new(Semaphore::new(16)),
                },
                rx,
            )
        }
        pub async fn propose(
            &self,
            request: &Value,
            source: &Mux,
            hello: &Value,
            stream: &mut Stream,
        ) -> Result<()> {
            let result = self.prepare(request, source, hello).await;
            match result {
                Ok((offer, slot)) => {
                    let info = offer.listener.info();
                    let reply = json!({"ok":true,"transport_upgrade":{"protocol":"quic","udp_port":info.port,"server_spki_sha256":info.spki_sha256}});
                    stream.write_all(format!("{reply}\n").as_bytes()).await?;
                    slot.send(offer);
                }
                Err(code) => {
                    let reply = json!({"ok":false,"code":code,"error":code});
                    stream.write_all(format!("{reply}\n").as_bytes()).await?;
                }
            }
            stream.shutdown().await?;
            Ok(())
        }

        async fn prepare(
            &self,
            request: &Value,
            source: &Mux,
            hello: &Value,
        ) -> std::result::Result<(Offer, mpsc::OwnedPermit<Offer>), &'static str> {
            let Mux::Ssh(source) = source else {
                return Err("unsupported");
            };
            if hello["ssh_connection"]
                .as_str()
                .is_none_or(|s| s.is_empty())
            {
                return Err("unsupported");
            }
            let (peer, token, wait) = validate(request)?;
            let permit = self
                .available
                .clone()
                .try_acquire_owned()
                .map_err(|_| "busy")?;
            let slot = self.queue.clone().try_reserve_owned().map_err(|_| "busy")?;
            let identity = QuicIdentity::generate().map_err(|_| "failed")?;
            let mut config = ListenConfig::new(identity, peer, token);
            config.accept_timeout = wait;
            let listener = QuicListener::bind(config).await.map_err(|_| "failed")?;
            Ok((
                Offer {
                    listener,
                    hello: hello.clone(),
                    source: source.clone(),
                    _permit: permit,
                },
                slot,
            ))
        }
    }

    fn validate(
        request: &Value,
    ) -> std::result::Result<([u8; 32], Vec<u8>, Duration), &'static str> {
        let bad = "bad_params";
        if !request.is_object() {
            return Err(bad);
        }
        if request["protocol"] != "quic" {
            return Err("unsupported");
        }
        let spki = request["client_spki_sha256"].as_str().ok_or(bad)?;
        if spki.len() != 64 || !spki.bytes().all(|x| x.is_ascii_hexdigit()) {
            return Err(bad);
        }
        let peer = parse_spki_sha256(spki).map_err(|_| bad)?;
        let token = request["token"]
            .as_str()
            .filter(|t| (32..=1024).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or(bad)?;
        let ms = match request.get("accept_timeout_ms") {
            None => 10000,
            Some(n) => n.as_f64().ok_or(bad)?.clamp(1000., 15000.) as u64,
        };
        Ok((peer, token.as_bytes().to_vec(), Duration::from_millis(ms)))
    }
}
