//! L2 Hello payload canonical JSON encoding, validation, and version/capability
//! negotiation.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::error::HandshakeError;

/// Noise IK prologue for hublink v1.
pub const HUBLINK_PROLOGUE: &[u8] = b"hublink/1";
pub const HUBLINK_PROTO_VERSION: u32 = 1;
pub const HUBLINK_API_VERSION: u32 = 6;

pub const FORWARD_CAPABILITY: &str = "forward.stream";
pub const PAIRING_REQUEST_CAPABILITY: &str = "pairing.request";
pub const VAULT_PROOF_CAPABILITY: &str = "vault.proof";
pub const BROWSER_CONTROL_CAPABILITY: &str = "browser.control";
pub const SAVE_PRECONDITIONS_CAPABILITY: &str = "save.preconditions";

pub const MAX_CAPS: usize = 128;
pub const MAX_BUILD_LEN: usize = 128;
pub const MAX_HELLO_BYTES: usize = 16 * 1024;
const MAX_VERSION_NUM: u32 = 0x7fff_ffff;

/// Inclusive `[min, max]` protocol or API version range.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct VersionRange {
    pub min: u32,
    pub max: u32,
}

impl VersionRange {
    pub const fn new(min: u32, max: u32) -> Self {
        Self { min, max }
    }

    pub const fn is_valid(&self) -> bool {
        self.min >= 1 && self.max >= self.min && self.max <= MAX_VERSION_NUM
    }
}

/// Client or server Hello payload serialized inside the Noise IK handshake.
///
/// Field declaration order matches the canonical JSON key order in
/// `spec/vectors/hublink/hello.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    pub proto: VersionRange,
    pub api: VersionRange,
    pub caps: Vec<String>,
    pub build: String,
}

/// Session authorization mode negotiated in `HelloAccept`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionMode {
    Normal,
    Pairing,
}

/// Machine-readable handshake error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandshakeErrorCode {
    ProtoMismatch,
    ApiMismatch,
    DeviceUnknown,
    DeviceRevoked,
    BadHello,
    HandshakeFailed,
}

impl HandshakeErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ProtoMismatch => "proto_mismatch",
            Self::ApiMismatch => "api_mismatch",
            Self::DeviceUnknown => "device_unknown",
            Self::DeviceRevoked => "device_revoked",
            Self::BadHello => "bad_hello",
            Self::HandshakeFailed => "handshake_failed",
        }
    }
}

/// Peer's advertised version ranges included in `HelloAccept`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerRanges {
    pub proto: VersionRange,
    pub api: VersionRange,
}

/// Positive server response to a client Hello.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HelloAccept {
    pub proto: u32,
    pub api: u32,
    pub caps: Vec<String>,
    pub build: String,
    pub mode: Option<SessionMode>,
    pub peer: Option<PeerRanges>,
}

/// Negative server response to a client Hello.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HelloReject {
    pub error: HandshakeErrorCode,
    pub proto: Option<VersionRange>,
    pub api: Option<VersionRange>,
    pub build: Option<String>,
}

/// Server reply sent inside Noise IK message 2.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HelloReply {
    Accept(HelloAccept),
    Reject(HelloReject),
}

/// Validates a capability name against `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`.
pub fn is_valid_cap_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

/// Validates and normalizes a `Hello` (deduplicating capabilities in order).
pub fn validate_hello(hello: &Hello) -> Option<Hello> {
    if !hello.proto.is_valid() || !hello.api.is_valid() {
        return None;
    }
    if hello.caps.len() > MAX_CAPS || hello.build.encode_utf16().count() > MAX_BUILD_LEN {
        return None;
    }
    let mut seen = HashSet::with_capacity(hello.caps.len());
    let mut caps = Vec::with_capacity(hello.caps.len());
    for c in &hello.caps {
        if !is_valid_cap_name(c) {
            return None;
        }
        if seen.insert(c.as_str()) {
            caps.push(c.clone());
        }
    }
    Some(Hello {
        proto: hello.proto,
        api: hello.api,
        caps,
        build: hello.build.clone(),
    })
}

/// Validates a `HelloReply`.
pub fn validate_hello_reply(reply: &HelloReply) -> Option<HelloReply> {
    match reply {
        HelloReply::Accept(acc) => {
            if acc.proto < 1 || acc.api < 1 {
                return None;
            }
            if acc.caps.len() > MAX_CAPS || acc.build.encode_utf16().count() > MAX_BUILD_LEN {
                return None;
            }
            for c in &acc.caps {
                if !is_valid_cap_name(c) {
                    return None;
                }
            }
            if let Some(peer) = &acc.peer {
                if !peer.proto.is_valid() || !peer.api.is_valid() {
                    return None;
                }
            }
            Some(HelloReply::Accept(acc.clone()))
        }
        HelloReply::Reject(rej) => {
            if let Some(p) = &rej.proto {
                if !p.is_valid() {
                    return None;
                }
            }
            if let Some(a) = &rej.api {
                if !a.is_valid() {
                    return None;
                }
            }
            if let Some(ref b) = rej.build {
                if b.encode_utf16().count() > MAX_BUILD_LEN {
                    return None;
                }
            }
            Some(HelloReply::Reject(rej.clone()))
        }
    }
}

/// Deterministic UTF-8 JSON serialization for `Hello` (canonical key order).
pub fn encode_hello(hello: &Hello) -> Result<Vec<u8>, HandshakeError> {
    let valid = validate_hello(hello).ok_or_else(|| {
        HandshakeError::new(HandshakeErrorCode::BadHello, "invalid Hello payload")
    })?;
    let bytes = serde_json::to_vec(&valid)
        .map_err(|_| HandshakeError::new(HandshakeErrorCode::BadHello, "failed to encode Hello"))?;
    if bytes.len() > MAX_HELLO_BYTES {
        return Err(HandshakeError::new(
            HandshakeErrorCode::BadHello,
            format!("Hello payload {} exceeds {MAX_HELLO_BYTES}", bytes.len()),
        ));
    }
    Ok(bytes)
}

fn parse_strict_u32(v: &serde_json::Value) -> Option<u32> {
    let n = v.as_u64()?;
    u32::try_from(n).ok()
}

fn parse_range_value(v: &serde_json::Value) -> Option<VersionRange> {
    let obj = v.as_object()?;
    let min = parse_strict_u32(obj.get("min")?)?;
    let max = parse_strict_u32(obj.get("max")?)?;
    let r = VersionRange { min, max };
    r.is_valid().then_some(r)
}

/// Parses and validates a `Hello` payload from UTF-8 JSON bytes.
pub fn decode_hello(bytes: &[u8]) -> Result<Hello, HandshakeError> {
    if bytes.is_empty() || bytes.len() > MAX_HELLO_BYTES {
        return Err(HandshakeError::new(
            HandshakeErrorCode::BadHello,
            format!("Hello payload length {} out of bounds", bytes.len()),
        ));
    }
    let val: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| {
        HandshakeError::new(
            HandshakeErrorCode::BadHello,
            "Hello payload is not valid JSON",
        )
    })?;
    let obj = val.as_object().ok_or_else(|| {
        HandshakeError::new(
            HandshakeErrorCode::BadHello,
            "Hello payload failed schema validation",
        )
    })?;
    let proto = obj
        .get("proto")
        .and_then(parse_range_value)
        .ok_or_else(|| {
            HandshakeError::new(
                HandshakeErrorCode::BadHello,
                "Hello payload failed schema validation",
            )
        })?;
    let api = obj.get("api").and_then(parse_range_value).ok_or_else(|| {
        HandshakeError::new(
            HandshakeErrorCode::BadHello,
            "Hello payload failed schema validation",
        )
    })?;
    let caps_arr = obj.get("caps").and_then(|v| v.as_array()).ok_or_else(|| {
        HandshakeError::new(
            HandshakeErrorCode::BadHello,
            "Hello payload failed schema validation",
        )
    })?;
    let mut caps = Vec::with_capacity(caps_arr.len());
    for item in caps_arr {
        let s = item.as_str().ok_or_else(|| {
            HandshakeError::new(
                HandshakeErrorCode::BadHello,
                "Hello payload failed schema validation",
            )
        })?;
        caps.push(s.to_string());
    }
    let build = obj
        .get("build")
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            HandshakeError::new(
                HandshakeErrorCode::BadHello,
                "Hello payload failed schema validation",
            )
        })?
        .to_string();

    let raw = Hello {
        proto,
        api,
        caps,
        build,
    };
    validate_hello(&raw).ok_or_else(|| {
        HandshakeError::new(
            HandshakeErrorCode::BadHello,
            "Hello payload failed schema validation",
        )
    })
}

#[derive(Serialize)]
struct WireHelloAccept<'a> {
    ok: bool,
    proto: u32,
    api: u32,
    caps: &'a [String],
    build: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<SessionMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    peer: Option<PeerRanges>,
}

#[derive(Serialize)]
struct WireHelloReject<'a> {
    ok: bool,
    error: HandshakeErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    proto: Option<VersionRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    api: Option<VersionRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    build: Option<&'a str>,
}

/// Deterministic UTF-8 JSON serialization for `HelloReply` (canonical key order).
pub fn encode_hello_reply(reply: &HelloReply) -> Result<Vec<u8>, HandshakeError> {
    let valid = validate_hello_reply(reply).ok_or_else(|| {
        HandshakeError::new(HandshakeErrorCode::BadHello, "invalid HelloReply payload")
    })?;
    let bytes = match &valid {
        HelloReply::Accept(acc) => serde_json::to_vec(&WireHelloAccept {
            ok: true,
            proto: acc.proto,
            api: acc.api,
            caps: &acc.caps,
            build: &acc.build,
            mode: acc.mode,
            peer: acc.peer,
        }),
        HelloReply::Reject(rej) => serde_json::to_vec(&WireHelloReject {
            ok: false,
            error: rej.error,
            proto: rej.proto,
            api: rej.api,
            build: rej.build.as_deref(),
        }),
    }
    .map_err(|_| {
        HandshakeError::new(HandshakeErrorCode::BadHello, "failed to encode HelloReply")
    })?;
    if bytes.len() > MAX_HELLO_BYTES {
        return Err(HandshakeError::new(
            HandshakeErrorCode::BadHello,
            format!(
                "HelloReply payload {} exceeds {MAX_HELLO_BYTES}",
                bytes.len()
            ),
        ));
    }
    Ok(bytes)
}

/// Parses and validates a `HelloReply` payload from UTF-8 JSON bytes.
pub fn decode_hello_reply(bytes: &[u8]) -> Result<HelloReply, HandshakeError> {
    if bytes.is_empty() || bytes.len() > MAX_HELLO_BYTES {
        return Err(HandshakeError::new(
            HandshakeErrorCode::BadHello,
            format!("HelloReply payload length {} out of bounds", bytes.len()),
        ));
    }
    let val: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| {
        HandshakeError::new(
            HandshakeErrorCode::BadHello,
            "HelloReply payload is not valid JSON",
        )
    })?;
    let bad = || {
        HandshakeError::new(
            HandshakeErrorCode::BadHello,
            "HelloReply payload failed schema validation",
        )
    };
    let obj = val.as_object().ok_or_else(bad)?;
    let ok = obj.get("ok").and_then(|v| v.as_bool()).ok_or_else(bad)?;
    if ok {
        let proto = obj
            .get("proto")
            .and_then(parse_strict_u32)
            .ok_or_else(bad)?;
        let api = obj.get("api").and_then(parse_strict_u32).ok_or_else(bad)?;
        let caps_arr = obj.get("caps").and_then(|v| v.as_array()).ok_or_else(bad)?;
        let mut caps = Vec::with_capacity(caps_arr.len());
        for item in caps_arr {
            caps.push(item.as_str().ok_or_else(bad)?.to_string());
        }
        let build = obj
            .get("build")
            .and_then(|v| v.as_str())
            .ok_or_else(bad)?
            .to_string();
        let mode = match obj.get("mode") {
            None => None,
            Some(v) => match v.as_str() {
                Some("normal") => Some(SessionMode::Normal),
                Some("pairing") => Some(SessionMode::Pairing),
                _ => return Err(bad()),
            },
        };
        let peer = match obj.get("peer") {
            None => None,
            Some(v) => {
                let po = v.as_object().ok_or_else(bad)?;
                let p_proto = po
                    .get("proto")
                    .and_then(parse_range_value)
                    .ok_or_else(bad)?;
                let p_api = po.get("api").and_then(parse_range_value).ok_or_else(bad)?;
                Some(PeerRanges {
                    proto: p_proto,
                    api: p_api,
                })
            }
        };
        let reply = HelloReply::Accept(HelloAccept {
            proto,
            api,
            caps,
            build,
            mode,
            peer,
        });
        validate_hello_reply(&reply).ok_or_else(bad)
    } else {
        let err_str = obj.get("error").and_then(|v| v.as_str()).ok_or_else(bad)?;
        let error = match err_str {
            "proto_mismatch" => HandshakeErrorCode::ProtoMismatch,
            "api_mismatch" => HandshakeErrorCode::ApiMismatch,
            "device_unknown" => HandshakeErrorCode::DeviceUnknown,
            "device_revoked" => HandshakeErrorCode::DeviceRevoked,
            "bad_hello" => HandshakeErrorCode::BadHello,
            "handshake_failed" => HandshakeErrorCode::HandshakeFailed,
            _ => return Err(bad()),
        };
        let proto = match obj.get("proto") {
            None => None,
            Some(v) => Some(parse_range_value(v).ok_or_else(bad)?),
        };
        let api = match obj.get("api") {
            None => None,
            Some(v) => Some(parse_range_value(v).ok_or_else(bad)?),
        };
        let build = match obj.get("build") {
            None => None,
            Some(v) => Some(v.as_str().ok_or_else(bad)?.to_string()),
        };
        let reply = HelloReply::Reject(HelloReject {
            error,
            proto,
            api,
            build,
        });
        validate_hello_reply(&reply).ok_or_else(bad)
    }
}

/// Picks the highest common version between two inclusive ranges, or `None` if disjoint.
#[inline]
pub fn negotiate_version(a: VersionRange, b: VersionRange) -> Option<u32> {
    let lo = a.min.max(b.min);
    let hi = a.max.min(b.max);
    (lo <= hi).then_some(hi)
}

/// Successful negotiation output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NegotiatedHello {
    pub proto: u32,
    pub api: u32,
    /// Intersection of client and server advertised capabilities (in server order).
    pub caps: Vec<String>,
}

/// Outcome of negotiating client and server `Hello` descriptors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NegotiationOutcome {
    Ok(NegotiatedHello),
    Err(HandshakeErrorCode),
}

/// Negotiates highest common proto and api versions and common capabilities.
pub fn negotiate_hello(client: &Hello, server: &Hello) -> NegotiationOutcome {
    let Some(proto) = negotiate_version(client.proto, server.proto) else {
        return NegotiationOutcome::Err(HandshakeErrorCode::ProtoMismatch);
    };
    let Some(api) = negotiate_version(client.api, server.api) else {
        return NegotiationOutcome::Err(HandshakeErrorCode::ApiMismatch);
    };
    let client_caps: HashSet<&str> = client.caps.iter().map(|s| s.as_str()).collect();
    let caps = server
        .caps
        .iter()
        .filter(|c| client_caps.contains(c.as_str()))
        .cloned()
        .collect();
    NegotiationOutcome::Ok(NegotiatedHello { proto, api, caps })
}
