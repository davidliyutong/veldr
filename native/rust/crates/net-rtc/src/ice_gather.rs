//! Local UDP socket binding, host ICE candidate enumeration, and RFC 5389 STUN /
//! RFC 5766 TURN UDP client for server-reflexive (`srflx`) and relayed (`relay`)
//! candidate gathering and relay forwarding.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use hmac::{Hmac, KeyInit, Mac};
use md5::{Digest as Md5Digest, Md5};
use sha1::Sha1;
use str0m::net::Protocol;
use str0m::Candidate;
use tokio::net::UdpSocket;

use crate::protocol::RtcIceServer;

type HmacSha1 = Hmac<Sha1>;

const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
const STUN_HEADER_LEN: usize = 20;

const MSG_BINDING_REQUEST: u16 = 0x0001;
const MSG_BINDING_SUCCESS: u16 = 0x0101;
const MSG_ALLOCATE_REQUEST: u16 = 0x0003;
const MSG_ALLOCATE_SUCCESS: u16 = 0x0103;
const MSG_ALLOCATE_ERROR: u16 = 0x0113;
const MSG_REFRESH_REQUEST: u16 = 0x0004;
const MSG_CREATE_PERMISSION_REQUEST: u16 = 0x0008;
const MSG_SEND_INDICATION: u16 = 0x0016;
const MSG_DATA_INDICATION: u16 = 0x0017;

const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const ATTR_USERNAME: u16 = 0x0006;
const ATTR_MESSAGE_INTEGRITY: u16 = 0x0008;
const ATTR_ERROR_CODE: u16 = 0x0009;
const ATTR_LIFETIME: u16 = 0x000D;
const ATTR_XOR_PEER_ADDRESS: u16 = 0x0012;
const ATTR_DATA: u16 = 0x0013;
const ATTR_REALM: u16 = 0x0014;
const ATTR_NONCE: u16 = 0x0015;
const ATTR_XOR_RELAYED_ADDRESS: u16 = 0x0016;
const ATTR_REQUESTED_TRANSPORT: u16 = 0x0019;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

/// Parsed STUN/TURN URI endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IceServerEndpoint {
    Stun {
        host: String,
        port: u16,
    },
    TurnUdp {
        host: String,
        port: u16,
        username: String,
        credential: String,
    },
}

/// Parses `RtcIceServer` entries into UDP STUN/TURN endpoints.
pub fn parse_ice_servers(servers: &[RtcIceServer]) -> Vec<IceServerEndpoint> {
    let mut out = Vec::new();
    for srv in servers {
        for raw in &srv.urls {
            let trimmed = raw.trim();
            let (scheme, rest) = match trimmed.split_once(':') {
                Some((s, r)) => (s.to_ascii_lowercase(), r),
                None => continue,
            };
            let rest = rest.trim_start_matches("//");
            let (host_port, query) = match rest.split_once('?') {
                Some((hp, q)) => (hp, Some(q)),
                None => (rest, None),
            };
            // Skip explicit TCP-only TURN URLs for UDP socket gathering.
            if let Some(q) = query {
                if q.split('&')
                    .any(|kv| kv.eq_ignore_ascii_case("transport=tcp"))
                {
                    continue;
                }
            }
            let default_port = match scheme.as_str() {
                "stun" | "turn" => 3478,
                "stuns" | "turns" => 5349,
                _ => continue,
            };
            let Some((host, port)) = split_host_port(host_port, default_port) else {
                continue;
            };
            match scheme.as_str() {
                "stun" => out.push(IceServerEndpoint::Stun { host, port }),
                "turn" => {
                    if let (Some(user), Some(cred)) = (&srv.username, &srv.credential) {
                        if !user.is_empty() && !cred.is_empty() {
                            out.push(IceServerEndpoint::TurnUdp {
                                host,
                                port,
                                username: user.clone(),
                                credential: cred.clone(),
                            });
                        }
                    }
                }
                _ => {}
            }
        }
    }
    out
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

    Ok(sockets)
}

fn is_ipv6_link_local(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xffc0) == 0xfe80
}

fn is_ipv6_unique_local(ip: Ipv6Addr) -> bool {
    (ip.segments()[0] & 0xfe00) == 0xfc00
}

/// Active TURN UDP allocation state tracking server address, long-term auth
/// material, relayed address, permissions, and refresh deadline.
pub struct TurnAllocation {
    pub server_addr: SocketAddr,
    pub base_socket_idx: usize,
    pub base_local_addr: SocketAddr,
    pub relayed_addr: SocketAddr,
    pub username: String,
    pub realm: String,
    pub nonce: String,
    pub key_md5: [u8; 16],
    pub refresh_at: Instant,
    pub permissions: HashMap<IpAddr, Instant>,
}

/// Pending STUN binding or TURN allocate transaction awaiting a UDP reply.
pub enum PendingIceTxn {
    StunBinding {
        base_local_addr: SocketAddr,
        server_addr: SocketAddr,
    },
    TurnAllocateInitial {
        base_socket_idx: usize,
        base_local_addr: SocketAddr,
        server_addr: SocketAddr,
        username: String,
        credential: String,
    },
    TurnAllocateAuth {
        base_socket_idx: usize,
        base_local_addr: SocketAddr,
        server_addr: SocketAddr,
        username: String,
        realm: String,
        nonce: String,
        key_md5: [u8; 16],
    },
}

impl PendingIceTxn {
    fn server_addr(&self) -> SocketAddr {
        match self {
            PendingIceTxn::StunBinding { server_addr, .. }
            | PendingIceTxn::TurnAllocateInitial { server_addr, .. }
            | PendingIceTxn::TurnAllocateAuth { server_addr, .. } => *server_addr,
        }
    }
}

/// Result produced when an incoming UDP packet is consumed by STUN/TURN gathering
/// or unwrapped from a TURN Data Indication.
pub enum GatherPacketOutcome {
    /// Not a gathering/TURN control packet; pass straight to `str0m`.
    PassToRtc,
    /// Packet was a TURN Data Indication carrying a peer datagram.
    UnwrappedTurnData {
        peer_addr: SocketAddr,
        relayed_addr: SocketAddr,
        data: Vec<u8>,
    },
    /// Packet was handled as a STUN/TURN response; optionally discovered a new candidate.
    Consumed {
        new_candidate: Option<Candidate>,
        outbound_reply: Option<(usize, SocketAddr, Vec<u8>)>,
    },
}

/// Manages asynchronous STUN (`srflx`) and TURN (`relay`) UDP gathering and relay
/// encapsulation alongside the `str0m` UDP event loop.
pub struct IceGatherer {
    txns: HashMap<[u8; 12], PendingIceTxn>,
    pub allocations: Vec<TurnAllocation>,
}

impl IceGatherer {
    pub fn new() -> Self {
        Self {
            txns: HashMap::new(),
            allocations: Vec::new(),
        }
    }

    /// Starts STUN Binding and TURN Allocate transactions over the bound sockets.
    pub async fn start_gathering(
        &mut self,
        servers: &[RtcIceServer],
        sockets: &[BoundSocket],
        _include_loopback: bool,
    ) {
        let endpoints = parse_ice_servers(servers);
        if endpoints.is_empty() || sockets.is_empty() {
            return;
        }
        for ep in endpoints {
            let server_addr = {
                let (host, port) = match &ep {
                    IceServerEndpoint::Stun { host, port } => (host.as_str(), *port),
                    IceServerEndpoint::TurnUdp { host, port, .. } => (host.as_str(), *port),
                };
                let Ok(mut addrs) = tokio::net::lookup_host((host, port)).await else {
                    continue;
                };
                let Some(addr) = addrs.next() else {
                    continue;
                };
                addr
            };
            // Choose a matching IP-family socket whose loopback scope matches the server
            // (never send public STUN/TURN requests out of a loopback-bound socket).
            let Some((sock_idx, bound)) = sockets.iter().enumerate().find(|(_, b)| {
                b.local_addr.is_ipv4() == server_addr.is_ipv4()
                    && b.local_addr.ip().is_loopback() == server_addr.ip().is_loopback()
            }) else {
                continue;
            };

            let mut tid = [0u8; 12];
            rand::fill(&mut tid);

            match ep {
                IceServerEndpoint::Stun { .. } => {
                    let pkt = build_stun_binding_request(tid);
                    self.txns.insert(
                        tid,
                        PendingIceTxn::StunBinding {
                            base_local_addr: bound.local_addr,
                            server_addr,
                        },
                    );
                    let _ = bound.socket.send_to(&pkt, server_addr).await;
                }
                IceServerEndpoint::TurnUdp {
                    username,
                    credential,
                    ..
                } => {
                    let pkt = build_turn_allocate_request(tid, None);
                    self.txns.insert(
                        tid,
                        PendingIceTxn::TurnAllocateInitial {
                            base_socket_idx: sock_idx,
                            base_local_addr: bound.local_addr,
                            server_addr,
                            username,
                            credential,
                        },
                    );
                    let _ = bound.socket.send_to(&pkt, server_addr).await;
                }
            }
        }
    }

    /// Inspects an incoming UDP datagram: handles STUN/TURN gathering replies and
    /// unwraps TURN Data Indications before `str0m` processes the packet.
    pub fn handle_udp_packet(
        &mut self,
        from: SocketAddr,
        buf: &[u8],
        now: Instant,
    ) -> GatherPacketOutcome {
        if !is_stun_packet(buf) {
            return GatherPacketOutcome::PassToRtc;
        }
        let Ok(parsed) = parse_stun_packet(buf) else {
            return GatherPacketOutcome::PassToRtc;
        };

        // TURN Data Indication from an active TURN server.
        if parsed.msg_type == MSG_DATA_INDICATION {
            if let Some(alloc) = self.allocations.iter().find(|a| a.server_addr == from) {
                if let (Some(peer_addr), Some(data)) = (parsed.xor_peer_addr, parsed.data) {
                    return GatherPacketOutcome::UnwrappedTurnData {
                        peer_addr,
                        relayed_addr: alloc.relayed_addr,
                        data,
                    };
                }
            }
            return GatherPacketOutcome::Consumed {
                new_candidate: None,
                outbound_reply: None,
            };
        }

        // Verify both transaction ID and source address before consuming the transaction
        // so spoofed off-path packets cannot cancel a pending STUN/TURN gathering request.
        if self
            .txns
            .get(&parsed.tid)
            .is_none_or(|txn| txn.server_addr() != from)
        {
            return GatherPacketOutcome::PassToRtc;
        }
        let Some(txn) = self.txns.remove(&parsed.tid) else {
            return GatherPacketOutcome::PassToRtc;
        };

        match txn {
            PendingIceTxn::StunBinding {
                base_local_addr,
                server_addr,
            } => {
                let cand = if from == server_addr && parsed.msg_type == MSG_BINDING_SUCCESS {
                    parsed
                        .xor_mapped_addr
                        .or(parsed.mapped_addr)
                        .and_then(|mapped| {
                            Candidate::server_reflexive(mapped, base_local_addr, Protocol::Udp).ok()
                        })
                } else {
                    None
                };
                GatherPacketOutcome::Consumed {
                    new_candidate: cand,
                    outbound_reply: None,
                }
            }
            PendingIceTxn::TurnAllocateInitial {
                base_socket_idx,
                base_local_addr,
                server_addr,
                username,
                credential,
            } => {
                if parsed.msg_type == MSG_ALLOCATE_ERROR
                    && parsed.error_code == Some(401)
                    && from == server_addr
                {
                    if let (Some(realm), Some(nonce)) = (parsed.realm, parsed.nonce) {
                        let key_md5 = turn_long_term_key(&username, &realm, &credential);
                        let mut next_tid = [0u8; 12];
                        rand::fill(&mut next_tid);
                        let pkt = build_turn_allocate_request(
                            next_tid,
                            Some((&username, &realm, &nonce, &key_md5)),
                        );
                        self.txns.insert(
                            next_tid,
                            PendingIceTxn::TurnAllocateAuth {
                                base_socket_idx,
                                base_local_addr,
                                server_addr,
                                username,
                                realm,
                                nonce,
                                key_md5,
                            },
                        );
                        return GatherPacketOutcome::Consumed {
                            new_candidate: None,
                            outbound_reply: Some((base_socket_idx, server_addr, pkt)),
                        };
                    }
                }
                GatherPacketOutcome::Consumed {
                    new_candidate: None,
                    outbound_reply: None,
                }
            }
            PendingIceTxn::TurnAllocateAuth {
                base_socket_idx,
                base_local_addr,
                server_addr,
                username,
                realm,
                nonce,
                key_md5,
            } => {
                if parsed.msg_type == MSG_ALLOCATE_SUCCESS && from == server_addr {
                    if let Some(relayed_addr) = parsed.xor_relayed_addr {
                        let lifetime_secs = parsed.lifetime.unwrap_or(600).max(60);
                        let refresh_at = now + Duration::from_secs((lifetime_secs / 2) as u64);
                        self.allocations.push(TurnAllocation {
                            server_addr,
                            base_socket_idx,
                            base_local_addr,
                            relayed_addr,
                            username,
                            realm,
                            nonce,
                            key_md5,
                            refresh_at,
                            permissions: HashMap::new(),
                        });
                        let cand =
                            Candidate::relayed(relayed_addr, base_local_addr, Protocol::Udp).ok();
                        return GatherPacketOutcome::Consumed {
                            new_candidate: cand,
                            outbound_reply: None,
                        };
                    }
                }
                GatherPacketOutcome::Consumed {
                    new_candidate: None,
                    outbound_reply: None,
                }
            }
        }
    }

    /// If `source` matches an active TURN allocation's `relayed_addr`, returns the
    /// `(socket_idx, turn_server_addr, packets_to_send)` encapsulating `contents`
    /// (preceded by a `CreatePermission` request if needed).
    pub fn maybe_wrap_turn_send(
        &mut self,
        source: SocketAddr,
        destination: SocketAddr,
        contents: &[u8],
        now: Instant,
    ) -> Option<(usize, SocketAddr, Vec<Vec<u8>>)> {
        let alloc = self
            .allocations
            .iter_mut()
            .find(|a| a.relayed_addr == source)?;
        let mut packets = Vec::with_capacity(2);
        let peer_ip = destination.ip();
        let need_perm = alloc
            .permissions
            .get(&peer_ip)
            .is_none_or(|&exp| now >= exp);
        if need_perm {
            let mut tid = [0u8; 12];
            rand::fill(&mut tid);
            let perm = build_turn_create_permission(
                tid,
                destination,
                &alloc.username,
                &alloc.realm,
                &alloc.nonce,
                &alloc.key_md5,
            );
            alloc
                .permissions
                .insert(peer_ip, now + Duration::from_secs(240));
            packets.push(perm);
        }
        let mut tid = [0u8; 12];
        rand::fill(&mut tid);
        packets.push(build_turn_send_indication(tid, destination, contents));
        Some((alloc.base_socket_idx, alloc.server_addr, packets))
    }

    /// Builds TURN Refresh requests for any allocations due for renewal.
    pub fn poll_turn_refreshes(&mut self, now: Instant) -> Vec<(usize, SocketAddr, Vec<u8>)> {
        let mut out = Vec::new();
        for alloc in &mut self.allocations {
            if now >= alloc.refresh_at {
                alloc.refresh_at = now + Duration::from_secs(240);
                let mut tid = [0u8; 12];
                rand::fill(&mut tid);
                let pkt = build_turn_refresh(
                    tid,
                    600,
                    &alloc.username,
                    &alloc.realm,
                    &alloc.nonce,
                    &alloc.key_md5,
                );
                out.push((alloc.base_socket_idx, alloc.server_addr, pkt));
            }
        }
        out
    }
}

impl Default for IceGatherer {
    fn default() -> Self {
        Self::new()
    }
}

fn turn_long_term_key(username: &str, realm: &str, password: &str) -> [u8; 16] {
    let mut h = Md5::new();
    h.update(username.as_bytes());
    h.update(b":");
    h.update(realm.as_bytes());
    h.update(b":");
    h.update(password.as_bytes());
    h.finalize().into()
}

fn is_stun_packet(buf: &[u8]) -> bool {
    buf.len() >= STUN_HEADER_LEN
        && (buf[0] & 0xC0) == 0
        && u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]) == STUN_MAGIC_COOKIE
}

fn append_attr(buf: &mut Vec<u8>, attr_type: u16, value: &[u8]) {
    buf.extend_from_slice(&attr_type.to_be_bytes());
    buf.extend_from_slice(&(value.len() as u16).to_be_bytes());
    buf.extend_from_slice(value);
    let pad = (4 - (value.len() % 4)) % 4;
    for _ in 0..pad {
        buf.push(0);
    }
}

fn encode_xor_addr(addr: SocketAddr, tid: &[u8; 12]) -> Vec<u8> {
    let xport = addr.port() ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    match addr {
        SocketAddr::V4(v4) => {
            let mut out = Vec::with_capacity(8);
            out.push(0);
            out.push(0x01); // IPv4
            out.extend_from_slice(&xport.to_be_bytes());
            let ip_u32 = u32::from(*v4.ip()) ^ STUN_MAGIC_COOKIE;
            out.extend_from_slice(&ip_u32.to_be_bytes());
            out
        }
        SocketAddr::V6(v6) => {
            let mut out = Vec::with_capacity(20);
            out.push(0);
            out.push(0x02); // IPv6
            out.extend_from_slice(&xport.to_be_bytes());
            let mut mask = [0u8; 16];
            mask[..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
            mask[4..16].copy_from_slice(tid);
            let octets = v6.ip().octets();
            for i in 0..16 {
                out.push(octets[i] ^ mask[i]);
            }
            out
        }
    }
}

fn decode_xor_addr(val: &[u8], tid: &[u8; 12]) -> Option<SocketAddr> {
    if val.len() < 4 {
        return None;
    }
    let family = val[1];
    let xport = u16::from_be_bytes([val[2], val[3]]);
    let port = xport ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    match family {
        0x01 if val.len() >= 8 => {
            let raw = u32::from_be_bytes([val[4], val[5], val[6], val[7]]);
            let ip = Ipv4Addr::from(raw ^ STUN_MAGIC_COOKIE);
            Some(SocketAddr::new(IpAddr::V4(ip), port))
        }
        0x02 if val.len() >= 20 => {
            let mut mask = [0u8; 16];
            mask[..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
            mask[4..16].copy_from_slice(tid);
            let mut octets = [0u8; 16];
            for i in 0..16 {
                octets[i] = val[4 + i] ^ mask[i];
            }
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port))
        }
        _ => None,
    }
}

fn decode_mapped_addr(val: &[u8]) -> Option<SocketAddr> {
    if val.len() < 4 {
        return None;
    }
    let family = val[1];
    let port = u16::from_be_bytes([val[2], val[3]]);
    match family {
        0x01 if val.len() >= 8 => {
            let ip = Ipv4Addr::new(val[4], val[5], val[6], val[7]);
            Some(SocketAddr::new(IpAddr::V4(ip), port))
        }
        0x02 if val.len() >= 20 => {
            let octets: [u8; 16] = val[4..20].try_into().ok()?;
            Some(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(octets)), port))
        }
        _ => None,
    }
}

fn finalize_stun_packet(mut buf: Vec<u8>, integrity_key: Option<&[u8]>) -> Vec<u8> {
    if let Some(key) = integrity_key {
        // Length field includes MESSAGE-INTEGRITY (4 header + 20 HMAC = 24 bytes).
        let len_with_mi = (buf.len() - STUN_HEADER_LEN + 24) as u16;
        buf[2..4].copy_from_slice(&len_with_mi.to_be_bytes());
        let mut mac = <HmacSha1 as KeyInit>::new_from_slice(key).expect("HMAC key");
        mac.update(&buf);
        let tag = mac.finalize().into_bytes();
        append_attr(&mut buf, ATTR_MESSAGE_INTEGRITY, &tag);
    } else {
        let len = (buf.len() - STUN_HEADER_LEN) as u16;
        buf[2..4].copy_from_slice(&len.to_be_bytes());
    }
    buf
}

fn stun_header(msg_type: u16, tid: [u8; 12]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(64);
    buf.extend_from_slice(&msg_type.to_be_bytes());
    buf.extend_from_slice(&0u16.to_be_bytes());
    buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    buf.extend_from_slice(&tid);
    buf
}

fn build_stun_binding_request(tid: [u8; 12]) -> Vec<u8> {
    finalize_stun_packet(stun_header(MSG_BINDING_REQUEST, tid), None)
}

fn build_turn_allocate_request(
    tid: [u8; 12],
    auth: Option<(&str, &str, &str, &[u8; 16])>,
) -> Vec<u8> {
    let mut buf = stun_header(MSG_ALLOCATE_REQUEST, tid);
    // REQUESTED-TRANSPORT: UDP (17), 3 reserved zero bytes.
    append_attr(&mut buf, ATTR_REQUESTED_TRANSPORT, &[17, 0, 0, 0]);
    if let Some((user, realm, nonce, key)) = auth {
        append_attr(&mut buf, ATTR_USERNAME, user.as_bytes());
        append_attr(&mut buf, ATTR_REALM, realm.as_bytes());
        append_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
        finalize_stun_packet(buf, Some(key))
    } else {
        finalize_stun_packet(buf, None)
    }
}

fn build_turn_create_permission(
    tid: [u8; 12],
    peer: SocketAddr,
    user: &str,
    realm: &str,
    nonce: &str,
    key: &[u8; 16],
) -> Vec<u8> {
    let mut buf = stun_header(MSG_CREATE_PERMISSION_REQUEST, tid);
    append_attr(
        &mut buf,
        ATTR_XOR_PEER_ADDRESS,
        &encode_xor_addr(peer, &tid),
    );
    append_attr(&mut buf, ATTR_USERNAME, user.as_bytes());
    append_attr(&mut buf, ATTR_REALM, realm.as_bytes());
    append_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
    finalize_stun_packet(buf, Some(key))
}

fn build_turn_refresh(
    tid: [u8; 12],
    lifetime_secs: u32,
    user: &str,
    realm: &str,
    nonce: &str,
    key: &[u8; 16],
) -> Vec<u8> {
    let mut buf = stun_header(MSG_REFRESH_REQUEST, tid);
    append_attr(&mut buf, ATTR_LIFETIME, &lifetime_secs.to_be_bytes());
    append_attr(&mut buf, ATTR_USERNAME, user.as_bytes());
    append_attr(&mut buf, ATTR_REALM, realm.as_bytes());
    append_attr(&mut buf, ATTR_NONCE, nonce.as_bytes());
    finalize_stun_packet(buf, Some(key))
}

fn build_turn_send_indication(tid: [u8; 12], peer: SocketAddr, data: &[u8]) -> Vec<u8> {
    let mut buf = stun_header(MSG_SEND_INDICATION, tid);
    append_attr(
        &mut buf,
        ATTR_XOR_PEER_ADDRESS,
        &encode_xor_addr(peer, &tid),
    );
    append_attr(&mut buf, ATTR_DATA, data);
    finalize_stun_packet(buf, None)
}

struct ParsedStun {
    msg_type: u16,
    tid: [u8; 12],
    mapped_addr: Option<SocketAddr>,
    xor_mapped_addr: Option<SocketAddr>,
    xor_relayed_addr: Option<SocketAddr>,
    xor_peer_addr: Option<SocketAddr>,
    data: Option<Vec<u8>>,
    realm: Option<String>,
    nonce: Option<String>,
    lifetime: Option<u32>,
    error_code: Option<u16>,
}

fn parse_stun_packet(buf: &[u8]) -> Result<ParsedStun, ()> {
    if !is_stun_packet(buf) {
        return Err(());
    }
    let msg_type = u16::from_be_bytes([buf[0], buf[1]]);
    let body_len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    if body_len % 4 != 0 || STUN_HEADER_LEN + body_len > buf.len() {
        return Err(());
    }
    let tid: [u8; 12] = buf[8..20].try_into().map_err(|_| ())?;
    let mut out = ParsedStun {
        msg_type,
        tid,
        mapped_addr: None,
        xor_mapped_addr: None,
        xor_relayed_addr: None,
        xor_peer_addr: None,
        data: None,
        realm: None,
        nonce: None,
        lifetime: None,
        error_code: None,
    };

    let mut off = STUN_HEADER_LEN;
    let end = STUN_HEADER_LEN + body_len;
    while off + 4 <= end {
        let attr_type = u16::from_be_bytes([buf[off], buf[off + 1]]);
        let attr_len = u16::from_be_bytes([buf[off + 2], buf[off + 3]]) as usize;
        off += 4;
        if off + attr_len > end {
            return Err(());
        }
        let val = &buf[off..off + attr_len];
        match attr_type {
            ATTR_MAPPED_ADDRESS => out.mapped_addr = decode_mapped_addr(val),
            ATTR_XOR_MAPPED_ADDRESS => out.xor_mapped_addr = decode_xor_addr(val, &tid),
            ATTR_XOR_RELAYED_ADDRESS => out.xor_relayed_addr = decode_xor_addr(val, &tid),
            ATTR_XOR_PEER_ADDRESS => out.xor_peer_addr = decode_xor_addr(val, &tid),
            ATTR_DATA => out.data = Some(val.to_vec()),
            ATTR_REALM if val.len() <= 763 => {
                out.realm = std::str::from_utf8(val).ok().map(String::from);
            }
            ATTR_NONCE if val.len() <= 763 => {
                out.nonce = std::str::from_utf8(val).ok().map(String::from);
            }
            ATTR_LIFETIME if val.len() == 4 => {
                out.lifetime = Some(u32::from_be_bytes([val[0], val[1], val[2], val[3]]));
            }
            ATTR_ERROR_CODE if val.len() >= 4 && val[3] < 100 => {
                let class = (val[2] & 0x07) as u16;
                let number = val[3] as u16;
                out.error_code = Some(class * 100 + number);
            }
            _ => {}
        }
        let pad = (4 - (attr_len % 4)) % 4;
        off = off.saturating_add(attr_len + pad);
    }

    Ok(out)
}
