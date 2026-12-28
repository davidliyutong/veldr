//! Network I/O of one peer connection: local UDP sockets, name lookups, TCP
//! connections to TURN servers and the STUN/TURN client on top of them. Slow
//! work runs in tasks of the connection, so the session loop never waits for it.

use std::collections::HashSet;
use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use socket2::SockRef;
use str0m::net::{Protocol, Receive, Transmit};
use str0m::Candidate;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::mpsc;
use tokio::task::JoinSet;

use crate::core::RtcCore;
use crate::ice_gather::{
    parse_ice_servers, GatherPacketOutcome, IceGatherer, IceServerEndpoint, Route, TurnTransport,
};
use crate::protocol::RtcSessionConfig;
use crate::stun::{message_len, STUN_HEADER_LEN};

const LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
const TCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

// Together these bound what a flood of the UDP ports can hold in memory. ICE,
// DTLS and SCTP stay below a path MTU of 1500 bytes.
const UDP_QUEUE: usize = 1024;
const MAX_DATAGRAM: usize = 2048;

const TCP_QUEUE: usize = 256;
const EVENT_QUEUE: usize = 256;

/// Receive errors in a row that are read past at once: on Windows every ICMP
/// "port unreachable" fails one receive while the socket keeps working.
const FREE_RECV_ERRORS: u32 = 16;
const MAX_RECV_BACKOFF: Duration = Duration::from_secs(1);

/// Bound local UDP socket paired with its concrete local socket address.
pub struct BoundSocket {
    pub local_addr: SocketAddr,
    pub socket: Arc<UdpSocket>,
}

/// Enumerates eligible local host IPs and binds one UDP socket per IP.
/// When `include_loopback` is true, always includes `127.0.0.1` first so local
/// tests connect deterministically in milliseconds.
pub async fn bind_local_sockets(include_loopback: bool) -> std::io::Result<Vec<BoundSocket>> {
    let mut ips: Vec<IpAddr> = Vec::new();
    let mut seen: HashSet<IpAddr> = HashSet::new();

    if include_loopback {
        let lo = IpAddr::V4(Ipv4Addr::LOCALHOST);
        seen.insert(lo);
        ips.push(lo);
    }

    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            let ip = iface.ip();
            if ip.is_unspecified() || ip.is_multicast() {
                continue;
            }
            if ip.is_loopback() {
                continue;
            }
            match ip {
                IpAddr::V4(v4) if v4.is_link_local() => continue,
                IpAddr::V6(v6) if is_ipv6_link_local(v6) || is_ipv6_unique_local(v6) => continue,
                _ => {}
            }
            if seen.insert(ip) {
                ips.push(ip);
            }
        }
    }

    // Fallback when no non-loopback interfaces were found (e.g. isolated container).
    if ips.is_empty() {
        ips.push(IpAddr::V4(Ipv4Addr::LOCALHOST));
    }

    let mut sockets = Vec::new();
    for ip in ips {
        if let Ok(sock) = UdpSocket::bind(SocketAddr::new(ip, 0)).await {
            if let Ok(local_addr) = sock.local_addr() {
                sockets.push(BoundSocket {
                    local_addr,
                    socket: Arc::new(sock),
                });
            }
        }
    }

    if sockets.is_empty() {
        let sock = UdpSocket::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)).await?;
        let local_addr = sock.local_addr()?;
        sockets.push(BoundSocket {
            local_addr,
            socket: Arc::new(sock),
        });
    }

    // SCTP can deliver several fragmented messages before the reader is
    // scheduled. Leave room for a burst in the kernel as well as the bounded
    // channel. Keep larger defaults and respect the system's socket limit.
    const RX_BURST: usize = 1 << 20;
    for bound in &sockets {
        let socket = SockRef::from(bound.socket.as_ref());
        if socket.recv_buffer_size().is_ok_and(|size| size < RX_BURST) {
            let _ = socket.set_recv_buffer_size(RX_BURST);
        }
    }
    Ok(sockets)
}

fn is_ipv6_link_local(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xffc0) == 0xfe80
}

fn is_ipv6_unique_local(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xfe00) == 0xfc00
}

pub(crate) struct UdpPacketIn {
    socket: usize,
    from: SocketAddr,
    data: Vec<u8>,
}

/// Something the network side has for the session loop.
pub(crate) enum NetEvent {
    Udp(UdpPacketIn),
    Resolved {
        endpoint: IceServerEndpoint,
        addrs: Vec<SocketAddr>,
    },
    TcpConnected {
        conn: usize,
        local_addr: SocketAddr,
        username: String,
        credential: String,
    },
    TcpMessage {
        conn: usize,
        data: Vec<u8>,
    },
    TcpFailed,
    TcpClosed {
        conn: usize,
    },
}

pub(crate) struct IceNet {
    sockets: Vec<BoundSocket>,
    client: IceGatherer,
    udp_rx: mpsc::Receiver<UdpPacketIn>,
    events_tx: mpsc::Sender<NetEvent>,
    events_rx: mpsc::Receiver<NetEvent>,
    /// Outbound queues of the TCP connections, indexed by `Route::Tcp`.
    tcp: Vec<mpsc::Sender<Vec<u8>>>,
    /// Lookups and TCP connects that can still lead to a candidate.
    preparing: usize,
    gathering_reported: bool,
    /// Aborted when the connection is dropped.
    tasks: JoinSet<()>,
}

impl IceNet {
    /// Adds the host candidates to `core` and starts gathering the others.
    pub(crate) fn start(
        cfg: &RtcSessionConfig,
        sockets: Vec<BoundSocket>,
        core: &mut RtcCore,
    ) -> Self {
        Self::start_with(cfg, sockets, core, |host, port| async move {
            tokio::net::lookup_host((host.as_str(), port))
                .await
                .map(Iterator::collect)
                .unwrap_or_default()
        })
    }

    fn start_with<L, F>(
        cfg: &RtcSessionConfig,
        sockets: Vec<BoundSocket>,
        core: &mut RtcCore,
        lookup: L,
    ) -> Self
    where
        L: Fn(String, u16) -> F,
        F: Future<Output = Vec<SocketAddr>> + Send + 'static,
    {
        for bound in &sockets {
            if let Ok(cand) = Candidate::host(bound.local_addr, Protocol::Udp) {
                core.add_local_candidate(cand);
            }
        }
        let parsed = parse_ice_servers(&cfg.ice_servers);
        if !parsed.unusable.is_empty() {
            core.report_error(
                "ice_server_unsupported",
                format!(
                    "ignored ICE servers (supported: stun:, and turn: with credentials over udp or tcp): {}",
                    parsed.unusable.join(", ")
                ),
            );
        }

        let (udp_tx, udp_rx) = mpsc::channel(UDP_QUEUE);
        let (events_tx, events_rx) = mpsc::channel(EVENT_QUEUE);
        let mut tasks = JoinSet::new();
        for (socket, bound) in sockets.iter().enumerate() {
            tasks.spawn(read_datagrams(bound.socket.clone(), socket, udp_tx.clone()));
        }
        let preparing = parsed.endpoints.len();
        for endpoint in parsed.endpoints {
            let (host, port) = endpoint.address();
            let found = lookup(host.to_string(), port);
            let events = events_tx.clone();
            tasks.spawn(async move {
                let addrs = tokio::time::timeout(LOOKUP_TIMEOUT, found)
                    .await
                    .unwrap_or_default();
                let _ = events.send(NetEvent::Resolved { endpoint, addrs }).await;
            });
        }
        Self {
            sockets,
            client: IceGatherer::new(),
            udp_rx,
            events_tx,
            events_rx,
            tcp: Vec::new(),
            preparing,
            gathering_reported: false,
            tasks,
        }
    }

    /// Waits for the next event. Cancel safe.
    pub(crate) async fn next_event(&mut self) -> NetEvent {
        tokio::select! {
            biased;
            Some(event) = self.events_rx.recv() => event,
            Some(packet) = self.udp_rx.recv() => NetEvent::Udp(packet),
            else => std::future::pending().await,
        }
    }

    pub(crate) async fn handle_event(&mut self, event: NetEvent, core: &mut RtcCore) {
        let now = Instant::now();
        match event {
            NetEvent::Udp(packet) => {
                let route = Route::Udp {
                    socket: packet.socket,
                    server: packet.from,
                };
                let local = self.sockets[packet.socket].local_addr;
                self.handle_packet(route, Some((packet.from, local)), &packet.data, core, now);
            }
            NetEvent::Resolved { endpoint, addrs } => {
                self.preparing -= 1;
                self.contact(endpoint, addrs, now);
            }
            NetEvent::TcpConnected {
                conn,
                local_addr,
                username,
                credential,
            } => {
                self.preparing -= 1;
                let route = Route::Tcp { conn };
                self.client
                    .allocate(route, local_addr, username, credential, now);
            }
            NetEvent::TcpMessage { conn, data } => {
                self.handle_packet(Route::Tcp { conn }, None, &data, core, now);
            }
            NetEvent::TcpFailed => self.preparing -= 1,
            NetEvent::TcpClosed { conn } => self.client.route_closed(Route::Tcp { conn }),
        }
        self.flush().await;
    }

    /// Runs the STUN/TURN timers. Returns when to call this again at the latest.
    pub(crate) async fn poll(&mut self, core: &mut RtcCore) -> Option<Instant> {
        self.client.handle_timeout(Instant::now());
        self.flush().await;
        if !self.gathering_reported && self.preparing == 0 && !self.client.is_gathering() {
            self.gathering_reported = true;
            core.mark_gathering_complete();
        }
        self.client.next_deadline()
    }

    pub(crate) async fn transmit(&mut self, t: Transmit) {
        if self
            .client
            .relay(t.source, t.destination, &t.contents, Instant::now())
        {
            return self.flush().await;
        }
        let v4 = t.destination.is_ipv4();
        let bound = self
            .sockets
            .iter()
            .find(|b| b.local_addr == t.source)
            .or_else(|| self.sockets.iter().find(|b| b.local_addr.is_ipv4() == v4));
        if let Some(b) = bound {
            let _ = b.socket.send_to(&t.contents, t.destination).await;
        }
    }

    pub(crate) async fn close(mut self) {
        self.client.release();
        self.flush().await;
    }

    fn handle_packet(
        &mut self,
        route: Route,
        udp: Option<(SocketAddr, SocketAddr)>,
        data: &[u8],
        core: &mut RtcCore,
        now: Instant,
    ) {
        let relayed;
        let (from, to, data) = match self.client.handle_packet(route, data, now) {
            GatherPacketOutcome::PassToRtc => match udp {
                Some((from, to)) => (from, to, data),
                None => return,
            },
            GatherPacketOutcome::UnwrappedTurnData {
                peer_addr,
                relayed_addr,
                data,
            } => {
                relayed = data;
                (peer_addr, relayed_addr, relayed.as_slice())
            }
            GatherPacketOutcome::Candidate(cand) => return core.add_local_candidate(cand),
            GatherPacketOutcome::Consumed => return,
        };
        if let Ok(recv) = Receive::new(Protocol::Udp, from, to, data) {
            core.handle_receive(now, recv);
        }
    }

    /// Starts the requests to a resolved server: over UDP from every socket that
    /// can reach it, since only some of them may have a route to the Internet.
    fn contact(&mut self, endpoint: IceServerEndpoint, addrs: Vec<SocketAddr>, now: Instant) {
        let families = [true, false].map(|v4| addrs.iter().copied().find(|a| a.is_ipv4() == v4));
        if let IceServerEndpoint::Turn {
            transport: TurnTransport::Tcp,
            username,
            credential,
            ..
        } = endpoint
        {
            let addrs: Vec<SocketAddr> = families.into_iter().flatten().collect();
            return self.connect(addrs, username, credential);
        }
        for server in families.into_iter().flatten() {
            for (socket, bound) in self.sockets.iter().enumerate() {
                let base = bound.local_addr;
                if base.is_ipv4() != server.is_ipv4()
                    || base.ip().is_loopback() != server.ip().is_loopback()
                {
                    continue;
                }
                let route = Route::Udp { socket, server };
                match &endpoint {
                    IceServerEndpoint::Stun { .. } => self.client.query_stun(route, base, now),
                    IceServerEndpoint::Turn {
                        username,
                        credential,
                        ..
                    } => {
                        self.client
                            .allocate(route, base, username.clone(), credential.clone(), now)
                    }
                }
            }
        }
    }

    fn connect(&mut self, addrs: Vec<SocketAddr>, username: String, credential: String) {
        self.preparing += 1;
        let conn = self.tcp.len();
        let (tx, rx) = mpsc::channel(TCP_QUEUE);
        self.tcp.push(tx);
        let events = self.events_tx.clone();
        self.tasks.spawn(async move {
            let connecting = TcpStream::connect(addrs.as_slice());
            let stream = tokio::time::timeout(TCP_CONNECT_TIMEOUT, connecting).await;
            let connected = match stream {
                Ok(Ok(stream)) => stream.local_addr().ok().map(|addr| (stream, addr)),
                _ => None,
            };
            let Some((stream, local_addr)) = connected else {
                let _ = events.send(NetEvent::TcpFailed).await;
                return;
            };
            let ready = NetEvent::TcpConnected {
                conn,
                local_addr,
                username,
                credential,
            };
            if events.send(ready).await.is_ok() {
                relay_stream(stream, conn, rx, &events).await;
                let _ = events.send(NetEvent::TcpClosed { conn }).await;
            }
        });
    }

    async fn flush(&mut self) {
        while let Some((route, packet)) = self.client.poll_transmit() {
            match route {
                Route::Udp { socket, server } => {
                    let _ = self.sockets[socket].socket.send_to(&packet, server).await;
                }
                // A full queue drops the datagram, as a congested UDP path does.
                Route::Tcp { conn } => {
                    let _ = self.tcp[conn].try_send(packet);
                }
            }
        }
    }
}

/// Carries whole STUN messages both ways until either direction ends.
async fn relay_stream(
    mut stream: TcpStream,
    conn: usize,
    mut outbound: mpsc::Receiver<Vec<u8>>,
    events: &mpsc::Sender<NetEvent>,
) {
    let _ = stream.set_nodelay(true);
    let (mut reader, mut writer) = stream.split();
    let read = async {
        while let Some(data) = read_message(&mut reader).await {
            if events
                .send(NetEvent::TcpMessage { conn, data })
                .await
                .is_err()
            {
                break;
            }
        }
    };
    let write = async {
        while let Some(packet) = outbound.recv().await {
            if writer.write_all(&packet).await.is_err() {
                break;
            }
        }
    };
    tokio::select! {
        _ = read => {}
        _ = write => {}
    }
}

async fn read_message(reader: &mut (impl AsyncRead + Unpin)) -> Option<Vec<u8>> {
    let mut header = [0u8; STUN_HEADER_LEN];
    reader.read_exact(&mut header).await.ok()?;
    let mut data = vec![0u8; message_len(&header)?];
    data[..STUN_HEADER_LEN].copy_from_slice(&header);
    reader.read_exact(&mut data[STUN_HEADER_LEN..]).await.ok()?;
    Some(data)
}

trait DatagramSource {
    fn recv(
        &self,
        buf: &mut [u8],
    ) -> impl Future<Output = std::io::Result<(usize, SocketAddr)>> + Send;
}

impl DatagramSource for Arc<UdpSocket> {
    async fn recv(&self, buf: &mut [u8]) -> std::io::Result<(usize, SocketAddr)> {
        self.recv_from(buf).await
    }
}

/// Reads until the session is gone. An error never ends it: a UDP socket has no
/// connection to lose, and ICE decides when the peer is out of reach.
async fn read_datagrams(source: impl DatagramSource, socket: usize, tx: mpsc::Sender<UdpPacketIn>) {
    let mut buf = vec![0u8; MAX_DATAGRAM];
    let mut errors = 0u32;
    while !tx.is_closed() {
        match source.recv(&mut buf).await {
            Ok((n, from)) => {
                errors = 0;
                let data = buf[..n].to_vec();
                // A full queue drops the datagram; the protocols above retransmit.
                let _ = tx.try_send(UdpPacketIn { socket, from, data });
            }
            Err(_) => {
                errors = errors.saturating_add(1);
                if let Some(over) = errors.checked_sub(FREE_RECV_ERRORS + 1) {
                    let backoff = Duration::from_millis(10 << over.min(7));
                    tokio::time::sleep(backoff.min(MAX_RECV_BACKOFF)).await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::CoreAction;
    use crate::protocol::{RtcEvent, RtcIceServer, RtcRole};
    use crate::stun::testing::{answer, error, xor_v4};
    use crate::stun::{ATTR_ERROR_CODE, ATTR_NONCE, ATTR_REALM, ATTR_XOR_RELAYED_ADDRESS};
    use std::sync::atomic::{AtomicU32, Ordering};

    async fn loopback() -> BoundSocket {
        let socket = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        BoundSocket {
            local_addr: socket.local_addr().unwrap(),
            socket: Arc::new(socket),
        }
    }

    fn config(urls: Vec<String>) -> RtcSessionConfig {
        let mut cfg = RtcSessionConfig::new(RtcRole::Offerer);
        cfg.ice_servers = vec![RtcIceServer {
            urls,
            username: Some("user".into()),
            credential: Some("secret".into()),
        }];
        cfg
    }

    #[tokio::test]
    async fn turn_over_tcp_yields_a_relay_candidate() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let relay = xor_v4("198.51.100.7:5000");
            let challenge: [(u16, &[u8]); 3] = [
                (ATTR_ERROR_CODE, &error(401)),
                (ATTR_REALM, b"realm"),
                (ATTR_NONCE, b"nonce"),
            ];
            let granted: [(u16, &[u8]); 1] = [(ATTR_XOR_RELAYED_ADDRESS, &relay)];
            for (class, attrs) in [(0x0110, &challenge[..]), (0x0100, &granted[..])] {
                let request = read_message(&mut stream).await.unwrap();
                // Message boundaries do not follow the segments of the stream.
                for part in answer(&request, class, attrs).chunks(7) {
                    stream.write_all(part).await.unwrap();
                    stream.flush().await.unwrap();
                }
            }
            stream
        });

        let cfg = config(vec![
            format!("turn:{addr}?transport=tcp"),
            "turns:turn.invalid:5349".into(),
        ]);
        let mut core = RtcCore::new(&cfg, Instant::now());
        let mut net = IceNet::start(&cfg, vec![loopback().await], &mut core);
        let mut unsupported = None;
        let relay = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                while core.has_pending_actions() {
                    match core.poll_action(Instant::now()) {
                        CoreAction::Event(RtcEvent::IceCandidate { candidate, .. })
                            if candidate.contains("typ relay") =>
                        {
                            return candidate;
                        }
                        CoreAction::Event(RtcEvent::Error { message, .. }) => {
                            unsupported = Some(message);
                        }
                        _ => {}
                    }
                }
                let event = net.next_event().await;
                net.handle_event(event, &mut core).await;
            }
        })
        .await
        .unwrap();
        assert!(relay.contains("198.51.100.7 5000"), "{relay}");
        assert!(unsupported.unwrap().contains("turns:turn.invalid:5349"));
        drop(server.await.unwrap());
    }

    #[tokio::test]
    async fn every_socket_gathers_while_another_lookup_hangs() {
        let server = loopback().await;
        let port = server.local_addr.port();
        let sockets = vec![loopback().await, loopback().await];
        let mut want: Vec<_> = sockets.iter().map(|b| b.local_addr).collect();
        let cfg = config(vec![
            "stun:hangs.invalid".into(),
            format!("stun:127.0.0.1:{port}"),
        ]);
        let mut core = RtcCore::new(&cfg, Instant::now());
        let mut net = IceNet::start_with(&cfg, sockets, &mut core, |host, port| async move {
            match host.parse::<IpAddr>() {
                Ok(ip) => vec![SocketAddr::new(ip, port)],
                Err(_) => std::future::pending().await,
            }
        });
        let event = net.next_event().await;
        net.handle_event(event, &mut core).await;
        let mut got = Vec::new();
        let mut buf = [0u8; 64];
        for _ in 0..want.len() {
            got.push(server.socket.recv_from(&mut buf).await.unwrap().1);
        }
        got.sort();
        want.sort();
        assert_eq!(got, want);
    }

    /// Fails `errors` times, then delivers datagrams without end.
    struct Flaky {
        errors: u32,
        calls: Arc<AtomicU32>,
    }

    impl DatagramSource for Flaky {
        async fn recv(&self, buf: &mut [u8]) -> std::io::Result<(usize, SocketAddr)> {
            tokio::task::yield_now().await;
            if self.calls.fetch_add(1, Ordering::Relaxed) < self.errors {
                return Err(std::io::ErrorKind::ConnectionReset.into());
            }
            buf[0] = 7;
            Ok((1, "127.0.0.1:9".parse().unwrap()))
        }
    }

    fn read_from(errors: u32) -> (mpsc::Receiver<UdpPacketIn>, Arc<AtomicU32>) {
        let (tx, rx) = mpsc::channel(4);
        let calls = Arc::new(AtomicU32::new(0));
        let source = Flaky {
            errors,
            calls: calls.clone(),
        };
        tokio::spawn(read_datagrams(source, 0, tx));
        (rx, calls)
    }

    #[tokio::test(start_paused = true)]
    async fn receive_errors_neither_end_the_reader_nor_spin() {
        let begun = tokio::time::Instant::now();
        let (mut rx, _) = read_from(3);
        assert_eq!(rx.recv().await.unwrap().data, [7]);
        assert_eq!(begun.elapsed(), Duration::ZERO, "a few errors cost no time");
        drop(rx);

        let (_rx, calls) = read_from(u32::MAX);
        tokio::time::sleep(Duration::from_secs(60)).await;
        let calls = calls.load(Ordering::Relaxed);
        assert!((60..100).contains(&calls), "{calls} receives in a minute");
    }

    #[tokio::test]
    async fn a_flood_drops_datagrams_instead_of_queueing_them() {
        let (rx, calls) = read_from(0);
        while calls.load(Ordering::Relaxed) < 100 {
            tokio::task::yield_now().await;
        }
        assert_eq!(rx.len(), rx.max_capacity());
    }
}
