//! RFC 5389 STUN / RFC 5766 TURN message encoding and bounded parsing.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use hmac::{Hmac, KeyInit, Mac};
use md5::{Digest as Md5Digest, Md5};
use sha1::Sha1;

type HmacSha1 = Hmac<Sha1>;

pub(crate) type TransactionId = [u8; 12];

const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
pub(crate) const STUN_HEADER_LEN: usize = 20;

pub(crate) const MSG_BINDING_REQUEST: u16 = 0x0001;
pub(crate) const MSG_ALLOCATE_REQUEST: u16 = 0x0003;
pub(crate) const MSG_REFRESH_REQUEST: u16 = 0x0004;
pub(crate) const MSG_CREATE_PERMISSION_REQUEST: u16 = 0x0008;
pub(crate) const MSG_SEND_INDICATION: u16 = 0x0016;
pub(crate) const MSG_DATA_INDICATION: u16 = 0x0017;

pub(crate) const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
pub(crate) const ATTR_USERNAME: u16 = 0x0006;
pub(crate) const ATTR_MESSAGE_INTEGRITY: u16 = 0x0008;
pub(crate) const ATTR_ERROR_CODE: u16 = 0x0009;
pub(crate) const ATTR_LIFETIME: u16 = 0x000D;
pub(crate) const ATTR_XOR_PEER_ADDRESS: u16 = 0x0012;
pub(crate) const ATTR_DATA: u16 = 0x0013;
pub(crate) const ATTR_REALM: u16 = 0x0014;
pub(crate) const ATTR_NONCE: u16 = 0x0015;
pub(crate) const ATTR_XOR_RELAYED_ADDRESS: u16 = 0x0016;
pub(crate) const ATTR_REQUESTED_TRANSPORT: u16 = 0x0019;
pub(crate) const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

pub(crate) fn long_term_key(username: &str, realm: &str, password: &str) -> [u8; 16] {
    let mut h = Md5::new();
    h.update(username.as_bytes());
    h.update(b":");
    h.update(realm.as_bytes());
    h.update(b":");
    h.update(password.as_bytes());
    h.finalize().into()
}

/// The whole length of the message that starts with `header`, or `None` when it
/// is not a STUN header. A TURN client over a byte stream frames messages by it.
pub(crate) fn message_len(header: &[u8; STUN_HEADER_LEN]) -> Option<usize> {
    let body = u16::from_be_bytes([header[2], header[3]]) as usize;
    (is_stun_packet(header) && body % 4 == 0).then_some(STUN_HEADER_LEN + body)
}

fn is_stun_packet(buf: &[u8]) -> bool {
    buf.len() >= STUN_HEADER_LEN
        && (buf[0] & 0xC0) == 0
        && u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]) == STUN_MAGIC_COOKIE
}

/// Builds one message under a fresh random transaction id.
pub(crate) struct MessageBuilder {
    buf: Vec<u8>,
    tid: TransactionId,
}

impl MessageBuilder {
    pub(crate) fn new(msg_type: u16) -> Self {
        let mut tid = [0u8; 12];
        rand::fill(&mut tid);
        let mut buf = Vec::with_capacity(128);
        buf.extend_from_slice(&msg_type.to_be_bytes());
        buf.extend_from_slice(&0u16.to_be_bytes());
        buf.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        buf.extend_from_slice(&tid);
        Self { buf, tid }
    }

    pub(crate) fn attr(mut self, attr_type: u16, value: &[u8]) -> Self {
        append_attr(&mut self.buf, attr_type, value);
        self
    }

    pub(crate) fn peer(self, peer: SocketAddr) -> Self {
        let value = encode_xor_addr(peer, &self.tid);
        self.attr(ATTR_XOR_PEER_ADDRESS, &value)
    }

    pub(crate) fn finish(mut self) -> (TransactionId, Vec<u8>) {
        self.set_len(0);
        (self.tid, self.buf)
    }

    /// Finishes with MESSAGE-INTEGRITY, which covers a length that includes itself.
    pub(crate) fn finish_signed(mut self, key: &[u8; 16]) -> (TransactionId, Vec<u8>) {
        self.set_len(24);
        let mut mac = <HmacSha1 as KeyInit>::new_from_slice(key).expect("HMAC key");
        mac.update(&self.buf);
        let tag = mac.finalize().into_bytes();
        append_attr(&mut self.buf, ATTR_MESSAGE_INTEGRITY, &tag);
        (self.tid, self.buf)
    }

    fn set_len(&mut self, extra: usize) {
        let len = (self.buf.len() - STUN_HEADER_LEN + extra) as u16;
        self.buf[2..4].copy_from_slice(&len.to_be_bytes());
    }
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

pub(crate) struct ParsedStun {
    pub(crate) msg_type: u16,
    pub(crate) tid: TransactionId,
    pub(crate) mapped_addr: Option<SocketAddr>,
    pub(crate) xor_mapped_addr: Option<SocketAddr>,
    pub(crate) xor_relayed_addr: Option<SocketAddr>,
    pub(crate) xor_peer_addr: Option<SocketAddr>,
    pub(crate) data: Option<Vec<u8>>,
    pub(crate) realm: Option<String>,
    pub(crate) nonce: Option<String>,
    pub(crate) lifetime: Option<u32>,
    pub(crate) error_code: Option<u16>,
}

pub(crate) fn parse_stun_packet(buf: &[u8]) -> Option<ParsedStun> {
    if !is_stun_packet(buf) {
        return None;
    }
    let msg_type = u16::from_be_bytes([buf[0], buf[1]]);
    let body_len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    if body_len % 4 != 0 || STUN_HEADER_LEN + body_len > buf.len() {
        return None;
    }
    let tid: [u8; 12] = buf[8..20].try_into().ok()?;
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
            return None;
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

    Some(out)
}

#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    /// Answers `request` with a message of `class` (0x0100 success, 0x0110 error).
    /// XOR-encoded addresses among `attrs` must be IPv4: IPv6 ones mix in the id.
    pub(crate) fn answer(request: &[u8], class: u16, attrs: &[(u16, &[u8])]) -> Vec<u8> {
        let msg_type = u16::from_be_bytes([request[0], request[1]]) | class;
        let (_, mut out) = attrs
            .iter()
            .fold(MessageBuilder::new(msg_type), |m, (t, v)| m.attr(*t, v))
            .finish();
        out[8..20].copy_from_slice(&request[8..20]);
        out
    }

    pub(crate) fn error(code: u16) -> [u8; 4] {
        [0, 0, (code / 100) as u8, (code % 100) as u8]
    }

    pub(crate) fn xor_v4(addr: &str) -> Vec<u8> {
        encode_xor_addr(addr.parse().unwrap(), &[0; 12])
    }
}
