//! Sans-IO STUN and TURN client: ICE server URLs, server-reflexive and relayed
//! candidate gathering, and the upkeep of TURN allocations and permissions.
//! `ice_net` performs the I/O.

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

use str0m::net::Protocol;
use str0m::Candidate;

use crate::protocol::RtcIceServer;
use crate::stun::{
    long_term_key, parse_stun_packet, MessageBuilder, ParsedStun, TransactionId, ATTR_DATA,
    ATTR_LIFETIME, ATTR_NONCE, ATTR_REALM, ATTR_REQUESTED_TRANSPORT, ATTR_USERNAME,
    MSG_ALLOCATE_REQUEST, MSG_BINDING_REQUEST, MSG_CREATE_PERMISSION_REQUEST, MSG_DATA_INDICATION,
    MSG_REFRESH_REQUEST, MSG_SEND_INDICATION,
};

/// Bits that turn a request type into its success or error response.
const RESPONSE_SUCCESS: u16 = 0x0100;
const RESPONSE_ERROR: u16 = 0x0110;

// RFC 5389 section 7.2.1 retransmission over UDP, 7.2.2 timeout over TCP.
const INITIAL_RTO: Duration = Duration::from_millis(500);
const MAX_SENDS: u32 = 7;
const LAST_WAIT: Duration = Duration::from_secs(8);
const STREAM_TIMEOUT: Duration = Duration::from_millis(39_500);

/// Nonce challenges answered for one request before it counts as refused.
const MAX_CHALLENGES: u8 = 3;
const RETRY_DELAY: Duration = Duration::from_secs(5);

const ALLOCATION_LIFETIME_SECS: u32 = 600;
// RFC 5766 section 8: a permission lives 300 s.
const PERMISSION_LIFETIME: Duration = Duration::from_secs(300);
const PERMISSION_RENEW_AFTER: Duration = Duration::from_secs(240);
const PERMISSION_REFUSED_FOR: Duration = Duration::from_secs(30);
/// Datagrams held for a peer until its permission is granted.
const MAX_HELD_DATAGRAMS: usize = 8;

const MAX_ICE_ENDPOINTS: usize = 16;

/// Transport to a TURN server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnTransport {
    Udp,
    Tcp,
}

/// Parsed STUN/TURN URI endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IceServerEndpoint {
    Stun {
        host: String,
        port: u16,
    },
    Turn {
        host: String,
        port: u16,
        transport: TurnTransport,
        username: String,
        credential: String,
    },
}

impl IceServerEndpoint {
    pub(crate) fn address(&self) -> (&str, u16) {
        match self {
            Self::Stun { host, port } | Self::Turn { host, port, .. } => (host, *port),
        }
    }
}

/// The endpoints of the configured ICE servers, and the URLs that cannot be used.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct ParsedIceServers {
    pub endpoints: Vec<IceServerEndpoint>,
    pub unusable: Vec<String>,
}

pub fn parse_ice_servers(servers: &[RtcIceServer]) -> ParsedIceServers {
    let mut out = ParsedIceServers::default();
    for srv in servers {
        for raw in &srv.urls {
            let url = raw.trim();
            match parse_ice_url(url, srv) {
                Some(ep) if out.endpoints.contains(&ep) => {}
                Some(ep) if out.endpoints.len() < MAX_ICE_ENDPOINTS => out.endpoints.push(ep),
                _ => out.unusable.push(url.to_string()),
            }
        }
    }
    out
}

fn parse_ice_url(url: &str, srv: &RtcIceServer) -> Option<IceServerEndpoint> {
    let (scheme, rest) = url.split_once(':')?;
    let rest = rest.trim_start_matches("//");
    let (host_port, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (host, port) = split_host_port(host_port, 3478)?;
    if scheme.eq_ignore_ascii_case("stun") {
        return Some(IceServerEndpoint::Stun { host, port });
    }
    // `stuns` and `turns` need a TLS client that validates public certificate
    // chains, which this crate has not.
    if !scheme.eq_ignore_ascii_case("turn") {
        return None;
    }
    let transport = match query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .find(|(k, _)| k.eq_ignore_ascii_case("transport"))
    {
        None => TurnTransport::Udp,
        Some((_, v)) if v.eq_ignore_ascii_case("udp") => TurnTransport::Udp,
        Some((_, v)) if v.eq_ignore_ascii_case("tcp") => TurnTransport::Tcp,
        Some(_) => return None,
    };
    Some(IceServerEndpoint::Turn {
        host,
        port,
        transport,
        username: srv.username.clone().filter(|s| !s.is_empty())?,
        credential: srv.credential.clone().filter(|s| !s.is_empty())?,
    })
}

fn split_host_port(s: &str, default_port: u16) -> Option<(String, u16)> {
    if let Some(rest) = s.strip_prefix('[') {
        let (host, after) = rest.split_once(']')?;
        let port = if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>().ok()?
        } else {
            default_port
        };
        return Some((host.to_string(), port));
    }
    if let Some((host, port_s)) = s.rsplit_once(':') {
        if let Ok(port) = port_s.parse::<u16>() {
            return Some((host.to_string(), port));
        }
    }
    if s.is_empty() {
        return None;
    }
    Some((s.to_string(), default_port))
}

/// How a message travels between this client and a STUN or TURN server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Udp { socket: usize, server: SocketAddr },
    Tcp { conn: usize },
}

/// What a received message turned out to be.
pub enum GatherPacketOutcome {
    /// Not part of any STUN/TURN exchange of this client.
    PassToRtc,
    /// A peer's datagram that arrived through a TURN relay.
    UnwrappedTurnData {
        peer_addr: SocketAddr,
        relayed_addr: SocketAddr,
        data: Vec<u8>,
    },
    Candidate(Candidate),
    Consumed,
}

struct Auth {
    realm: String,
    nonce: String,
    key: [u8; 16],
}

struct Allocation {
    route: Route,
    base: SocketAddr,
    username: String,
    credential: String,
    auth: Option<Auth>,
    state: AllocationState,
}

enum AllocationState {
    Allocating,
    Active(Relay),
    Ended,
}

struct Relay {
    addr: SocketAddr,
    expires_at: Instant,
    /// `None` while a Refresh is under way.
    refresh_at: Option<Instant>,
    permissions: HashMap<IpAddr, Permission>,
}

enum Permission {
    Requested {
        held: VecDeque<(SocketAddr, Vec<u8>)>,
    },
    Granted {
        expires_at: Instant,
        /// `None` while the renewal is under way.
        renew_at: Option<Instant>,
    },
    Refused {
        retry_at: Instant,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Request {
    Binding { base: SocketAddr },
    Allocate { alloc: usize },
    Refresh { alloc: usize },
    CreatePermission { alloc: usize, peer: IpAddr },
}

impl Request {
    fn msg_type(self) -> u16 {
        match self {
            Self::Binding { .. } => MSG_BINDING_REQUEST,
            Self::Allocate { .. } => MSG_ALLOCATE_REQUEST,
            Self::Refresh { .. } => MSG_REFRESH_REQUEST,
            Self::CreatePermission { .. } => MSG_CREATE_PERMISSION_REQUEST,
        }
    }

    fn alloc(self) -> Option<usize> {
        match self {
            Self::Binding { .. } => None,
            Self::Allocate { alloc }
            | Self::Refresh { alloc }
            | Self::CreatePermission { alloc, .. } => Some(alloc),
        }
    }
}

struct Transaction {
    request: Request,
    route: Route,
    packet: Vec<u8>,
    /// The nonce this request carried: a challenge that repeats it is a refusal.
    nonce: Option<String>,
    challenges: u8,
    sends: u32,
    next_at: Instant,
}

/// STUN/TURN client state of one peer connection.
#[derive(Default)]
pub struct IceGatherer {
    txns: HashMap<TransactionId, Transaction>,
    /// Indexed by `Request`; an ended allocation keeps its slot.
    allocations: Vec<Allocation>,
    outbound: VecDeque<(Route, Vec<u8>)>,
}

impl IceGatherer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Asks a STUN server for the public address of the socket bound to `base`.
    pub fn query_stun(&mut self, route: Route, base: SocketAddr, now: Instant) {
        self.start(Request::Binding { base }, route, 0, now);
    }

    /// Requests a relay from a TURN server.
    pub fn allocate(
        &mut self,
        route: Route,
        base: SocketAddr,
        username: String,
        credential: String,
        now: Instant,
    ) {
        // A server keeps one allocation per path.
        if self.allocations.iter().any(|a| a.route == route) {
            return;
        }
        let alloc = self.allocations.len();
        self.allocations.push(Allocation {
            route,
            base,
            username,
            credential,
            auth: None,
            state: AllocationState::Allocating,
        });
        self.start(Request::Allocate { alloc }, route, 0, now);
    }

    /// Whether a candidate can still come out of a request under way.
    pub fn is_gathering(&self) -> bool {
        self.txns.values().any(|t| {
            matches!(
                t.request,
                Request::Binding { .. } | Request::Allocate { .. }
            )
        })
    }

    pub fn poll_transmit(&mut self) -> Option<(Route, Vec<u8>)> {
        self.outbound.pop_front()
    }

    /// Ends what depended on a connection that closed.
    pub fn route_closed(&mut self, route: Route) {
        self.txns.retain(|_, t| t.route != route);
        self.outbound.retain(|(r, _)| *r != route);
        for alloc in self.allocations.iter_mut().filter(|a| a.route == route) {
            alloc.state = AllocationState::Ended;
        }
    }

    /// Tells the TURN servers to free the relays now instead of when they expire.
    pub fn release(&mut self) {
        self.txns.clear();
        for alloc in &mut self.allocations {
            if matches!(alloc.state, AllocationState::Active(_)) {
                let msg = MessageBuilder::new(MSG_REFRESH_REQUEST)
                    .attr(ATTR_LIFETIME, &0u32.to_be_bytes());
                let (_, packet) = sign(msg, &alloc.username, alloc.auth.as_ref());
                self.outbound.push_back((alloc.route, packet));
            }
            alloc.state = AllocationState::Ended;
        }
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        let refreshes = self.allocations.iter().filter_map(|a| match &a.state {
            AllocationState::Active(relay) => relay.refresh_at,
            _ => None,
        });
        self.txns.values().map(|t| t.next_at).chain(refreshes).min()
    }

    /// Retransmits or gives up what is due, and refreshes allocations.
    pub fn handle_timeout(&mut self, now: Instant) {
        let due: Vec<TransactionId> = self
            .txns
            .iter()
            .filter(|(_, t)| now >= t.next_at)
            .map(|(tid, _)| *tid)
            .collect();
        for tid in due {
            let Some(txn) = self.txns.get_mut(&tid) else {
                continue;
            };
            if matches!(txn.route, Route::Udp { .. }) && txn.sends < MAX_SENDS {
                txn.sends += 1;
                txn.next_at = now
                    + if txn.sends == MAX_SENDS {
                        LAST_WAIT
                    } else {
                        INITIAL_RTO * 2u32.pow(txn.sends - 1)
                    };
                self.outbound.push_back((txn.route, txn.packet.clone()));
            } else {
                let request = txn.request;
                self.txns.remove(&tid);
                self.failed(request, now);
            }
        }
        for alloc in 0..self.allocations.len() {
            let a = &mut self.allocations[alloc];
            let route = a.route;
            if let AllocationState::Active(relay) = &mut a.state {
                if relay.refresh_at.is_some_and(|at| now >= at) {
                    relay.refresh_at = None;
                    self.start(Request::Refresh { alloc }, route, 0, now);
                }
            }
        }
    }

    pub fn handle_packet(&mut self, route: Route, buf: &[u8], now: Instant) -> GatherPacketOutcome {
        let Some(msg) = parse_stun_packet(buf) else {
            return GatherPacketOutcome::PassToRtc;
        };
        if msg.msg_type == MSG_DATA_INDICATION {
            return self.relayed_data(route, msg);
        }
        // The peer's own ICE checks arrive on the same sockets, so only a known
        // transaction answered over the route it was sent on belongs here.
        if self.txns.get(&msg.tid).is_none_or(|t| t.route != route) {
            return GatherPacketOutcome::PassToRtc;
        }
        let Some(txn) = self.txns.remove(&msg.tid) else {
            return GatherPacketOutcome::PassToRtc;
        };
        let request = txn.request;
        if msg.msg_type == request.msg_type() | RESPONSE_SUCCESS {
            return self.succeeded(request, msg, now);
        }
        if msg.msg_type == request.msg_type() | RESPONSE_ERROR && self.answer_challenge(&txn, &msg)
        {
            self.start(request, route, txn.challenges + 1, now);
        } else {
            self.refused(request, now);
        }
        GatherPacketOutcome::Consumed
    }

    /// Sends `contents` through the relay whose address is `source`. False when
    /// `source` is no relay of this client.
    pub fn relay(
        &mut self,
        source: SocketAddr,
        peer: SocketAddr,
        contents: &[u8],
        now: Instant,
    ) -> bool {
        let Some((alloc, route, relay)) =
            self.allocations
                .iter_mut()
                .enumerate()
                .find_map(|(i, a)| match &mut a.state {
                    AllocationState::Active(r) if r.addr == source => Some((i, a.route, r)),
                    _ => None,
                })
        else {
            return false;
        };
        let request = Request::CreatePermission {
            alloc,
            peer: peer.ip(),
        };
        let hold = || Permission::Requested {
            held: VecDeque::from([(peer, contents.to_vec())]),
        };
        match relay.permissions.get_mut(&peer.ip()) {
            None => {
                relay.permissions.insert(peer.ip(), hold());
                self.start(request, route, 0, now);
            }
            Some(Permission::Requested { held }) => {
                if held.len() == MAX_HELD_DATAGRAMS {
                    held.pop_front();
                }
                held.push_back((peer, contents.to_vec()));
            }
            Some(Permission::Refused { retry_at }) if now < *retry_at => {}
            Some(p @ Permission::Refused { .. }) => {
                *p = hold();
                self.start(request, route, 0, now);
            }
            Some(Permission::Granted {
                expires_at,
                renew_at,
            }) => {
                let expired = now >= *expires_at;
                let renew = renew_at.is_some_and(|at| now >= at);
                if renew {
                    *renew_at = None;
                }
                if expired {
                    relay.permissions.insert(peer.ip(), hold());
                } else {
                    self.outbound
                        .push_back((route, send_indication(peer, contents)));
                }
                if renew {
                    self.start(request, route, 0, now);
                }
            }
        }
        true
    }

    fn start(&mut self, request: Request, route: Route, challenges: u8, now: Instant) {
        let msg = MessageBuilder::new(request.msg_type());
        let msg = match request {
            Request::Binding { .. } => msg,
            // UDP (17) between the relay and the peers, whatever the route.
            Request::Allocate { .. } => msg.attr(ATTR_REQUESTED_TRANSPORT, &[17, 0, 0, 0]),
            Request::Refresh { .. } => {
                msg.attr(ATTR_LIFETIME, &ALLOCATION_LIFETIME_SECS.to_be_bytes())
            }
            Request::CreatePermission { peer, .. } => msg.peer(SocketAddr::new(peer, 0)),
        };
        let alloc = request.alloc().map(|i| &self.allocations[i]);
        let auth = alloc.and_then(|a| a.auth.as_ref());
        let (tid, packet) = sign(msg, alloc.map_or("", |a| &a.username), auth);
        let nonce = auth.map(|a| a.nonce.clone());
        self.outbound.push_back((route, packet.clone()));
        self.txns.insert(
            tid,
            Transaction {
                request,
                route,
                packet,
                nonce,
                challenges,
                sends: 1,
                next_at: now
                    + match route {
                        Route::Udp { .. } => INITIAL_RTO,
                        Route::Tcp { .. } => STREAM_TIMEOUT,
                    },
            },
        );
    }

    /// Takes over the realm and nonce of a 401 or 438. False when repeating the
    /// request cannot help: the server refused the nonce it had just handed out.
    fn answer_challenge(&mut self, txn: &Transaction, msg: &ParsedStun) -> bool {
        let Some(alloc) = txn.request.alloc().map(|i| &mut self.allocations[i]) else {
            return false;
        };
        if !matches!(msg.error_code, Some(401 | 438)) || txn.challenges >= MAX_CHALLENGES {
            return false;
        }
        let Some(nonce) = msg.nonce.clone().filter(|n| txn.nonce.as_ref() != Some(n)) else {
            return false;
        };
        let realm = msg
            .realm
            .clone()
            .or_else(|| alloc.auth.as_ref().map(|a| a.realm.clone()));
        let Some(realm) = realm else {
            return false;
        };
        let key = long_term_key(&alloc.username, &realm, &alloc.credential);
        alloc.auth = Some(Auth { realm, nonce, key });
        true
    }

    fn succeeded(
        &mut self,
        request: Request,
        msg: ParsedStun,
        now: Instant,
    ) -> GatherPacketOutcome {
        let lifetime = msg.lifetime.unwrap_or(ALLOCATION_LIFETIME_SECS).max(60);
        let lifetime = Duration::from_secs(lifetime.into());
        let candidate = match request {
            Request::Binding { base } => msg
                .xor_mapped_addr
                .or(msg.mapped_addr)
                .and_then(|a| Candidate::server_reflexive(a, base, Protocol::Udp).ok()),
            Request::Allocate { alloc } => {
                let alloc = &mut self.allocations[alloc];
                let candidate = msg.xor_relayed_addr.and_then(|addr| {
                    let c = Candidate::relayed(addr, alloc.base, Protocol::Udp).ok()?;
                    Some((addr, c))
                });
                alloc.state = match &candidate {
                    None => AllocationState::Ended,
                    Some((addr, _)) => AllocationState::Active(Relay {
                        addr: *addr,
                        expires_at: now + lifetime,
                        refresh_at: Some(now + lifetime / 2),
                        permissions: HashMap::new(),
                    }),
                };
                candidate.map(|(_, c)| c)
            }
            Request::Refresh { alloc } => {
                if let AllocationState::Active(relay) = &mut self.allocations[alloc].state {
                    relay.expires_at = now + lifetime;
                    relay.refresh_at = Some(now + lifetime / 2);
                }
                None
            }
            Request::CreatePermission { alloc, peer } => {
                let alloc = &mut self.allocations[alloc];
                if let AllocationState::Active(relay) = &mut alloc.state {
                    let granted = Permission::Granted {
                        expires_at: now + PERMISSION_LIFETIME,
                        renew_at: Some(now + PERMISSION_RENEW_AFTER),
                    };
                    if let Some(Permission::Requested { held }) =
                        relay.permissions.insert(peer, granted)
                    {
                        self.outbound.extend(
                            held.iter()
                                .map(|(to, data)| (alloc.route, send_indication(*to, data))),
                        );
                    }
                }
                None
            }
        };
        candidate.map_or(
            GatherPacketOutcome::Consumed,
            GatherPacketOutcome::Candidate,
        )
    }

    /// The server answered that it will not do it.
    fn refused(&mut self, request: Request, now: Instant) {
        match request {
            Request::Refresh { alloc } => self.allocations[alloc].state = AllocationState::Ended,
            _ => self.failed(request, now),
        }
    }

    /// No useful answer came. What the server granted earlier holds until it expires.
    fn failed(&mut self, request: Request, now: Instant) {
        let Some(alloc) = request.alloc().map(|i| &mut self.allocations[i]) else {
            return;
        };
        match (request, &mut alloc.state) {
            (Request::Refresh { .. }, AllocationState::Active(relay)) if now < relay.expires_at => {
                relay.refresh_at = Some(now + RETRY_DELAY);
            }
            (Request::CreatePermission { peer, .. }, AllocationState::Active(relay)) => {
                match relay.permissions.get_mut(&peer) {
                    Some(Permission::Granted {
                        expires_at,
                        renew_at,
                    }) if now < *expires_at => *renew_at = Some(now + RETRY_DELAY),
                    _ => {
                        let retry_at = now + PERMISSION_REFUSED_FOR;
                        relay
                            .permissions
                            .insert(peer, Permission::Refused { retry_at });
                    }
                }
            }
            _ => alloc.state = AllocationState::Ended,
        }
    }

    fn relayed_data(&self, route: Route, msg: ParsedStun) -> GatherPacketOutcome {
        let relayed_addr = self.allocations.iter().find_map(|a| match &a.state {
            AllocationState::Active(relay) if a.route == route => Some(relay.addr),
            _ => None,
        });
        match (relayed_addr, msg.xor_peer_addr, msg.data) {
            (Some(relayed_addr), Some(peer_addr), Some(data)) => {
                GatherPacketOutcome::UnwrappedTurnData {
                    peer_addr,
                    relayed_addr,
                    data,
                }
            }
            _ => GatherPacketOutcome::Consumed,
        }
    }
}

fn sign(msg: MessageBuilder, username: &str, auth: Option<&Auth>) -> (TransactionId, Vec<u8>) {
    match auth {
        None => msg.finish(),
        Some(auth) => msg
            .attr(ATTR_USERNAME, username.as_bytes())
            .attr(ATTR_REALM, auth.realm.as_bytes())
            .attr(ATTR_NONCE, auth.nonce.as_bytes())
            .finish_signed(&auth.key),
    }
}

fn send_indication(peer: SocketAddr, data: &[u8]) -> Vec<u8> {
    MessageBuilder::new(MSG_SEND_INDICATION)
        .peer(peer)
        .attr(ATTR_DATA, data)
        .finish()
        .1
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stun::testing::{answer, error, xor_v4};
    use crate::stun::{ATTR_ERROR_CODE, ATTR_XOR_RELAYED_ADDRESS};

    const RELAY: &str = "198.51.100.7:5000";

    fn udp() -> Route {
        Route::Udp {
            socket: 0,
            server: "203.0.113.1:3478".parse().unwrap(),
        }
    }

    fn sent(c: &mut IceGatherer) -> Vec<ParsedStun> {
        raw_sent(c)
            .iter()
            .map(|p| parse_stun_packet(p).unwrap())
            .collect()
    }

    fn raw_sent(c: &mut IceGatherer) -> Vec<Vec<u8>> {
        std::iter::from_fn(|| c.poll_transmit().map(|(_, p)| p)).collect()
    }

    fn challenge(c: &mut IceGatherer, request: &[u8], code: u16, nonce: &str, now: Instant) {
        let attrs: [(u16, &[u8]); 3] = [
            (ATTR_ERROR_CODE, &error(code)),
            (ATTR_REALM, b"realm"),
            (ATTR_NONCE, nonce.as_bytes()),
        ];
        c.handle_packet(udp(), &answer(request, RESPONSE_ERROR, &attrs), now);
    }

    /// A client with a relay whose server handed out `nonce-1`.
    fn allocated(now: Instant) -> IceGatherer {
        let mut c = IceGatherer::new();
        let base = "192.0.2.1:4000".parse().unwrap();
        c.allocate(udp(), base, "user".into(), "secret".into(), now);
        let first = raw_sent(&mut c).remove(0);
        challenge(&mut c, &first, 401, "nonce-1", now);
        let signed = raw_sent(&mut c).remove(0);
        let relay = xor_v4(RELAY);
        let attrs: [(u16, &[u8]); 2] = [
            (ATTR_XOR_RELAYED_ADDRESS, &relay),
            (ATTR_LIFETIME, &600u32.to_be_bytes()),
        ];
        let got = c.handle_packet(udp(), &answer(&signed, RESPONSE_SUCCESS, &attrs), now);
        assert!(matches!(got, GatherPacketOutcome::Candidate(_)));
        c
    }

    fn relay(c: &mut IceGatherer, data: &[u8], now: Instant) {
        let peer = "192.0.2.9:9".parse().unwrap();
        assert!(c.relay(RELAY.parse().unwrap(), peer, data, now));
    }

    #[test]
    fn requests_are_retransmitted_until_the_server_counts_as_silent() {
        let start = Instant::now();
        let mut c = IceGatherer::new();
        c.query_stun(udp(), "192.0.2.1:4000".parse().unwrap(), start);
        let mut at = vec![0];
        while let Some(due) = c.next_deadline() {
            c.handle_timeout(due);
            if c.is_gathering() {
                at.push((due - start).as_millis());
            }
        }
        assert_eq!(at, [0, 500, 1500, 3500, 7500, 15500, 31500]);
        let requests = raw_sent(&mut c);
        assert_eq!(requests.len(), 7);
        assert!(requests.iter().all(|r| *r == requests[0]));
    }

    #[test]
    fn a_stale_nonce_is_replaced_for_refreshes_and_permissions() {
        let mut now = Instant::now();
        let mut c = allocated(now);
        relay(&mut c, b"check", now);
        let permission = raw_sent(&mut c).remove(0);
        challenge(&mut c, &permission, 438, "nonce-2", now);
        let again = sent(&mut c).remove(0);
        assert_eq!(again.msg_type, MSG_CREATE_PERMISSION_REQUEST);
        assert_eq!(again.nonce.as_deref(), Some("nonce-2"));

        now += Duration::from_secs(300);
        c.handle_timeout(now);
        let refresh = raw_sent(&mut c)
            .into_iter()
            .find(|p| parse_stun_packet(p).unwrap().msg_type == MSG_REFRESH_REQUEST)
            .unwrap();
        challenge(&mut c, &refresh, 438, "nonce-3", now);
        let again = raw_sent(&mut c).remove(0);
        assert_eq!(
            parse_stun_packet(&again).unwrap().nonce.as_deref(),
            Some("nonce-3")
        );
        c.handle_packet(udp(), &answer(&again, RESPONSE_SUCCESS, &[]), now);

        // The relay outlives its first lifetime.
        now += Duration::from_secs(301);
        relay(&mut c, b"late", now);
    }

    #[test]
    fn a_server_that_refuses_its_own_nonce_is_not_asked_again() {
        let now = Instant::now();
        let mut c = IceGatherer::new();
        let base = "192.0.2.1:4000".parse().unwrap();
        c.allocate(udp(), base, "user".into(), "wrong".into(), now);
        for _ in 0..2 {
            let request = raw_sent(&mut c).remove(0);
            challenge(&mut c, &request, 401, "nonce-1", now);
        }
        assert!(raw_sent(&mut c).is_empty());
        assert!(!c.is_gathering());
    }

    #[test]
    fn datagrams_wait_for_the_permission_and_it_is_renewed_in_time() {
        let mut now = Instant::now();
        let mut c = allocated(now);
        relay(&mut c, b"one", now);
        relay(&mut c, b"two", now);
        let requests = raw_sent(&mut c);
        assert_eq!(requests.len(), 1, "nothing is sent without a permission");
        c.handle_packet(udp(), &answer(&requests[0], RESPONSE_SUCCESS, &[]), now);
        let data: Vec<_> = sent(&mut c).into_iter().map(|m| m.data.unwrap()).collect();
        assert_eq!(data, [b"one", b"two"]);

        now += PERMISSION_RENEW_AFTER;
        relay(&mut c, b"three", now);
        let types: Vec<_> = sent(&mut c).iter().map(|m| m.msg_type).collect();
        assert_eq!(types, [MSG_SEND_INDICATION, MSG_CREATE_PERMISSION_REQUEST]);

        // Not renewed: past its lifetime the server would drop what is sent.
        now += Duration::from_secs(60);
        relay(&mut c, b"four", now);
        assert!(raw_sent(&mut c).is_empty());
    }
}
