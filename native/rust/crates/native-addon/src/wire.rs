//! Native, single-owner L0 endpoints. The production Noise attachment takes
//! the whole transport synchronously, before any data can reach JavaScript.
use crate::error::coded_error;
use bytes::Bytes;
use napi::bindgen_prelude::{Buffer, Uint8Array};
use napi::Result;
use napi_derive::napi;
use net_hublink::{L0Event, L0Sender, L0Transport, LaneClass, SendOutcome};
use net_wss::{Client, Connected, Limits, Listen, Server, Trust};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{watch, Mutex as AsyncMutex};
use tokio_util::sync::CancellationToken;

fn wss_error(err: impl std::fmt::Display) -> napi::Error {
    let message = err.to_string();
    let code = [
        "EADDRINUSE",
        "tls_pin_mismatch",
        "tls_cert_expired",
        "tls_cert_missing",
        "tls_cert_invalid",
        "insecure_scheme",
        "invalid_config",
    ]
    .into_iter()
    .find(|code| message.contains(code))
    .unwrap_or("connect_failed");
    coded_error(code, message)
}

#[napi(object)]
pub struct NativeWireLimits {
    pub max_message: u32,
    pub high: u32,
    pub low: u32,
    pub timeout_ms: u32,
}
impl From<NativeWireLimits> for Limits {
    fn from(value: NativeWireLimits) -> Self {
        Self {
            max_message: value.max_message as usize,
            high: value.high as usize,
            low: value.low as usize,
            timeout: Duration::from_millis(value.timeout_ms as u64),
        }
    }
}

#[napi(object)]
pub struct NativeWssDial {
    pub url: String,
    pub pinned: bool,
    pub pin: Option<Uint8Array>,
    pub roots: Option<Vec<String>>,
    pub server_name: Option<String>,
    pub ignore_dates: bool,
    pub headers: std::collections::HashMap<String, String>,
    pub limits: NativeWireLimits,
}

#[napi(object)]
pub struct NativeWssListen {
    pub host: String,
    pub port: u16,
    pub path: String,
    pub cert: String,
    pub key: String,
    pub max_connections: u32,
    pub limits: NativeWireLimits,
}

#[napi]
#[derive(Default)]
pub struct NativeDial {
    stop: CancellationToken,
}

#[napi]
impl NativeDial {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    #[napi]
    pub fn cancel(&self) {
        self.stop.cancel();
    }
    #[napi]
    pub async fn wss(&self, opts: NativeWssDial) -> Result<NativeLink> {
        let invalid = || coded_error("invalid_config", "invalid certificate pin");
        let pin = opts
            .pin
            .as_ref()
            .map(|p| <[u8; 32]>::try_from(p.as_ref()).map_err(|_| invalid()))
            .transpose()?;
        let trust = if opts.pinned {
            Trust::Pinned {
                pin: pin.ok_or_else(invalid)?,
                ignore_dates: opts.ignore_dates,
            }
        } else {
            Trust::System {
                roots: opts
                    .roots
                    .map(|list| list.into_iter().map(String::into_bytes).collect()),
                pin,
            }
        };
        let client = Client {
            url: opts.url,
            trust,
            server_name: opts.server_name,
            headers: opts.headers.into_iter().collect(),
            limits: opts.limits.into(),
        };
        tokio::select! {
            biased;
            _=self.stop.cancelled()=>Err(coded_error("connect_failed","cancelled")),
            result=net_wss::connect(client)=>result.map(NativeLink::from).map_err(wss_error)
        }
    }
}

#[napi]
pub struct NativeWssServer {
    inner: AsyncMutex<Option<Server>>,
    port: u16,
    stop: CancellationToken,
}
impl Drop for NativeWssServer {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

#[napi]
pub async fn wss_listen(opts: NativeWssListen) -> Result<NativeWssServer> {
    let handle = net_wss::listen(Listen {
        host: opts.host,
        port: opts.port,
        path: opts.path,
        cert: opts.cert.into_bytes(),
        key: opts.key.into_bytes(),
        max_connections: opts.max_connections as usize,
        limits: opts.limits.into(),
    })
    .await
    .map_err(wss_error)?;
    Ok(NativeWssServer {
        port: handle.address.port(),
        stop: handle.stop.clone(),
        inner: AsyncMutex::new(Some(handle)),
    })
}

#[napi]
impl NativeWssServer {
    #[napi(getter)]
    pub fn port(&self) -> u16 {
        self.port
    }

    #[napi]
    pub async fn accept(&self) -> Option<NativeLink> {
        let mut guard = self.inner.lock().await;
        let handle = guard.as_mut()?;
        tokio::select! {
            biased;
            _=self.stop.cancelled()=>None,
            link=handle.incoming.recv()=>link.map(NativeLink::from),
        }
    }
    #[napi]
    pub async fn close(&self) {
        self.stop.cancel();
        if let Some(mut server) = self.inner.lock().await.take() {
            server.close().await;
        }
    }
}

type Raw = Arc<AsyncMutex<tokio::sync::mpsc::UnboundedReceiver<L0Event>>>;
enum Endpoint {
    Open(L0Transport),
    Raw(Raw),
    Attached,
}

#[napi]
pub struct NativeLink {
    address: String,
    port: u16,
    wire: Mutex<Endpoint>,
    sender: Arc<dyn L0Sender>,
    closed: watch::Receiver<Option<String>>,
}

impl From<Connected> for NativeLink {
    fn from(conn: Connected) -> Self {
        Self {
            address: conn.remote.ip().to_string(),
            port: conn.remote.port(),
            sender: conn.transport.sender.clone(),
            closed: conn.end,
            wire: Mutex::new(Endpoint::Open(conn.transport)),
        }
    }
}

impl Drop for NativeLink {
    fn drop(&mut self) {
        if !matches!(self.wire.get_mut().unwrap(), Endpoint::Attached) {
            self.sender.close("unattached");
        }
    }
}
impl NativeLink {
    pub(crate) fn stream(
        wire: L0Transport,
        monitor: net_hublink::ByteStreamCloseHandle,
        child: Option<Arc<net_process::Running>>,
    ) -> Self {
        let (tx, closed) = watch::channel(None);
        tokio::spawn(async move {
            let reason = monitor.wait_closed().await;
            if let Some(child) = child {
                child.stop();
            }
            tx.send_replace(Some(reason));
        });
        Self {
            address: String::new(),
            port: 0,
            sender: wire.sender.clone(),
            wire: Mutex::new(Endpoint::Open(wire)),
            closed,
        }
    }

    pub(crate) fn take_transport(&self) -> Result<L0Transport> {
        let mut endpoint = self.wire.lock().unwrap();
        if matches!(*endpoint, Endpoint::Open(_)) {
            if let Endpoint::Open(wire) = std::mem::replace(&mut *endpoint, Endpoint::Attached) {
                return Ok(wire);
            }
        }
        Err(coded_error("link_in_use", "link already attached"))
    }
    fn raw(&self) -> Result<Raw> {
        let mut endpoint = self.wire.lock().unwrap();
        match std::mem::replace(&mut *endpoint, Endpoint::Attached) {
            Endpoint::Attached => Err(coded_error("link_in_use", "link already attached")),
            other => {
                let receiver = match other {
                    Endpoint::Raw(receiver) => receiver,
                    Endpoint::Open(wire) => Arc::new(AsyncMutex::new(wire.events)),
                    _ => unreachable!(),
                };
                *endpoint = Endpoint::Raw(receiver.clone());
                Ok(receiver)
            }
        }
    }
}

#[napi(object)]
pub struct NativeWireEvent {
    pub data: Option<Buffer>,
    pub drain: bool,
}

#[napi]
impl NativeLink {
    #[napi(getter)]
    pub fn remote_address(&self) -> String {
        self.address.clone()
    }
    #[napi(getter)]
    pub fn remote_port(&self) -> u16 {
        self.port
    }
    #[napi]
    pub fn close(&self, reason: String) {
        self.sender.close(&reason);
    }
    #[napi]
    pub async fn wait_closed(&self) -> String {
        let mut state = self.closed.clone();
        loop {
            if let Some(reason) = state.borrow().clone() {
                return reason;
            }
            if state.changed().await.is_err() {
                return "closed".into();
            }
        }
    }

    // Raw L0 consumers (transport interoperability tests) take the same
    // exclusive attachment as a session. The two can never race for input.
    #[napi]
    pub fn send(&self, data: Uint8Array) -> Result<bool> {
        let _ = self.raw()?;
        match self
            .sender
            .try_send(LaneClass::Control, Bytes::copy_from_slice(data.as_ref()))
        {
            SendOutcome::Sent => Ok(true),
            SendOutcome::Backpressured => Ok(false),
            SendOutcome::WouldBlock => Err(coded_error("backpressure", "wait for drain")),
            SendOutcome::Closed => Err(coded_error("closed", "link closed")),
        }
    }
    #[napi]
    pub async fn recv(&self) -> Result<Option<NativeWireEvent>> {
        let raw = self.raw()?;
        let mut guard = raw.lock().await;
        Ok(match guard.recv().await {
            Some(L0Event::Message { payload, .. }) => Some(NativeWireEvent {
                data: Some(payload.to_vec().into()),
                drain: false,
            }),
            Some(L0Event::Drain { .. }) => Some(NativeWireEvent {
                data: None,
                drain: true,
            }),
            _ => None,
        })
    }
}

#[napi(object)]
pub struct NativeDialCommand {
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<std::collections::HashMap<String, String>>,
    pub grace_ms: Option<u32>,
}

#[napi]
pub struct NativeTransportProcess {
    child: Arc<net_process::Running>,
    pipes: Mutex<Option<net_process::Pipes>>,
}

impl NativeTransportProcess {
    fn take(&self) -> Result<net_process::Pipes> {
        self.pipes
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| coded_error("link_in_use", "process already attached"))
    }
}

#[napi]
impl NativeTransportProcess {
    #[napi(constructor)]
    pub fn new(command: NativeDialCommand) -> Result<Self> {
        let opts = net_process::Options {
            executable: command.executable,
            args: command.args,
            cwd: command.cwd,
            env: command.env,
            grace: Duration::from_millis(command.grace_ms.unwrap_or(3000) as u64),
        };
        let (pipes, child) =
            napi::bindgen_prelude::within_runtime_if_available(|| net_process::spawn(opts))
                .map_err(|e| coded_error("spawn_failed", e))?;
        Ok(Self {
            child: Arc::new(child),
            pipes: Mutex::new(Some(pipes)),
        })
    }
    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.child.pid
    }

    #[napi]
    pub fn desktop(
        &self,
        opts: crate::hublink::NativeMuxOptions,
    ) -> Result<crate::NativeHublinkSession> {
        let pipes = self.take()?;
        local_session(
            pipes.input,
            pipes.output,
            net_hublink::Role::Initiator,
            opts,
        )
    }

    #[napi]
    pub fn close(&self) {
        self.child.stop();
    }
    #[napi]
    pub fn stderr_tail(&self) -> String {
        self.child.stderr_tail()
    }
    #[napi]
    pub async fn diagnostic(&self) -> Option<String> {
        self.child.diagnostic().await
    }
    #[napi]
    pub async fn exited(&self) -> i32 {
        self.child.exited().await
    }
    #[napi]
    pub fn relay(&self, max_message: u32) -> Result<NativeLink> {
        let pipes = self.take()?;
        let child = self.child.clone();
        napi::bindgen_prelude::within_runtime_if_available(|| {
            let mut opts = net_hublink::ByteStreamOptions::new(net_hublink::TransportKind::Ssh);
            opts.max_message = max_message as usize;
            let (wire, monitor) =
                net_hublink::spawn_byte_stream_transport_watched(pipes.input, pipes.output, opts)
                    .map_err(|e| coded_error("invalid_config", e))?;
            Ok(NativeLink::stream(wire, monitor, Some(child)))
        })
    }
    #[napi]
    pub fn yamux(
        &self,
        opts: crate::yamux::NativeYamuxConfig,
    ) -> Result<crate::yamux::NativeYamuxSession> {
        crate::yamux::NativeYamuxSession::from_pipes(self.take()?, opts, self.child.clone())
    }
}

// The sole unauthenticated L1 session is the private desktop pipe. Neither
// remote transports nor SSH relays can select this entry point.
fn local_session<R, W>(
    input: R,
    output: W,
    role: net_hublink::Role,
    opts: crate::hublink::NativeMuxOptions,
) -> Result<crate::NativeHublinkSession>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
    W: tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    napi::bindgen_prelude::within_runtime_if_available(|| {
        let transport = net_hublink::spawn_byte_stream_transport(
            input,
            output,
            net_hublink::ByteStreamOptions::new(net_hublink::TransportKind::Stdio),
        )
        .map_err(|e| coded_error("stdio", e))?;
        l1_session(transport, role, opts)
    })
}

fn l1_session(
    transport: L0Transport,
    role: net_hublink::Role,
    opts: crate::hublink::NativeMuxOptions,
) -> Result<crate::NativeHublinkSession> {
    use net_hublink::{open_l1_only_session, HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION};
    let mux = crate::hublink::build_mux_options(role, true, Some(opts));
    open_l1_only_session(
        transport,
        mux,
        HUBLINK_PROTO_VERSION,
        HUBLINK_API_VERSION,
        vec![],
    )
    .map(crate::NativeHublinkSession::from_session)
    .map_err(crate::error::hublink_error)
}

#[napi]
pub fn desktop_stdio(
    opts: crate::hublink::NativeMuxOptions,
) -> Result<crate::NativeHublinkSession> {
    napi::bindgen_prelude::within_runtime_if_available(|| {
        #[cfg(unix)]
        return l1_session(
            net_hublink::stdio::transport().map_err(|e| coded_error("stdio", e))?,
            net_hublink::Role::Responder,
            opts,
        );
        #[cfg(windows)]
        local_session(
            tokio::io::stdin(),
            tokio::io::stdout(),
            net_hublink::Role::Responder,
            opts,
        )
    })
}
