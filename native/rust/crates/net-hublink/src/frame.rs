//! L1 wire frame encoding, decoding, stream-kind lane mapping, and message
//! fragmentation for hublink proto v1.
//!
//! Fixed 10-byte big-endian header:
//! - `[0]`    `u8`    frame type (`1..=7`)
//! - `[1]`    `u8`    flags (`MORE=0x01`, `FIN=0x02`, `PONG=0x04`; reserved bits = 0)
//! - `[2..6]` `u32be` stream ID (`0` for session frames, `>= 1` for stream frames)
//! - `[6..10]` `u32be` aux metadata
//! - `[10..]` payload bytes

use bytes::{BufMut, Bytes, BytesMut};
use serde::{Deserialize, Serialize};

use crate::error::FrameCodecError;
use crate::transport::LaneClass;

/// Fixed L1 frame header length in bytes.
pub const FRAME_HEADER_LEN: usize = 10;

/// Maximum wire frame size including 1-byte lane tag and 16-byte AEAD tag.
pub const MAX_WIRE_FRAME: usize = 65_535;

/// Overhead added per encrypted frame by L2: 1-byte lane tag + 16-byte AEAD tag.
pub const ENCRYPTED_OVERHEAD: usize = 17;

/// Maximum plaintext L1 frame size so encrypted wire frame never exceeds 65535 bytes.
pub const MAX_PLAINTEXT_FRAME: usize = MAX_WIRE_FRAME - ENCRYPTED_OVERHEAD; // 65518

/// Maximum payload bytes per L1 frame at `MAX_PLAINTEXT_FRAME`.
pub const MAX_FRAME_PAYLOAD: usize = MAX_PLAINTEXT_FRAME - FRAME_HEADER_LEN; // 65508

/// Maximum reassembled single message size: 64 MiB.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

/// Maximum UTF-8 bytes carried in CANCEL or GOAWAY reason fields.
pub const MAX_REASON_BYTES: usize = 256;

/// L1 frame types.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum FrameType {
    Open = 1,
    Data = 2,
    Cancel = 3,
    Credit = 4,
    Ping = 5,
    Goaway = 6,
    SessionMsg = 7,
}

impl FrameType {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            1 => Some(Self::Open),
            2 => Some(Self::Data),
            3 => Some(Self::Cancel),
            4 => Some(Self::Credit),
            5 => Some(Self::Ping),
            6 => Some(Self::Goaway),
            7 => Some(Self::SessionMsg),
            _ => None,
        }
    }

    #[inline]
    pub const fn is_session_frame(self) -> bool {
        matches!(self, Self::Ping | Self::Goaway | Self::SessionMsg)
    }
}

/// Bit flags for L1 frame headers.
pub mod flags {
    pub const MORE: u8 = 0x01;
    pub const FIN: u8 = 0x02;
    pub const PONG: u8 = 0x04;
    pub const VALID_MASK: u8 = MORE | FIN | PONG;
}

/// Stream cancellation reason codes carried in CANCEL `aux`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum CancelCode {
    Cancelled = 0,
    Overflow = 1,
    ProtocolError = 2,
    Refused = 3,
    MessageTooLarge = 4,
}

impl CancelCode {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Cancelled,
            1 => Self::Overflow,
            2 => Self::ProtocolError,
            3 => Self::Refused,
            4 => Self::MessageTooLarge,
            _ => Self::Cancelled,
        }
    }

    #[inline]
    pub const fn as_u8(self) -> u8 {
        self as u8
    }
}

/// Logical stream kind selecting default initiator/responder lane assignment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[repr(u8)]
pub enum StreamKind {
    Request = 0,
    Upload = 1,
    Download = 2,
    Channel = 3,
    Forward = 4,
}

impl StreamKind {
    #[inline]
    pub const fn id(self) -> u8 {
        self as u8
    }

    #[inline]
    pub const fn from_id(id: u8) -> Option<Self> {
        match id {
            0 => Some(Self::Request),
            1 => Some(Self::Upload),
            2 => Some(Self::Download),
            3 => Some(Self::Channel),
            4 => Some(Self::Forward),
            _ => None,
        }
    }

    /// Fixed direction-to-lane mapping by stream kind:
    /// - `request`:  control <-> control
    /// - `upload`:   bulk -> control
    /// - `download`: control -> bulk
    /// - `channel`:  control -> events
    /// - `forward`:  bulk <-> bulk
    #[inline]
    pub const fn default_lanes(self) -> StreamLanes {
        match self {
            Self::Request => StreamLanes {
                init: LaneClass::Control,
                resp: LaneClass::Control,
            },
            Self::Upload => StreamLanes {
                init: LaneClass::Bulk,
                resp: LaneClass::Control,
            },
            Self::Download => StreamLanes {
                init: LaneClass::Control,
                resp: LaneClass::Bulk,
            },
            Self::Channel => StreamLanes {
                init: LaneClass::Control,
                resp: LaneClass::Events,
            },
            Self::Forward => StreamLanes {
                init: LaneClass::Bulk,
                resp: LaneClass::Bulk,
            },
        }
    }
}

/// Directional lanes for an L1 stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct StreamLanes {
    /// Lane used for initiator -> responder OPEN, DATA, and FIN frames.
    pub init: LaneClass,
    /// Lane used for responder -> initiator DATA and FIN frames.
    pub resp: LaneClass,
}

/// Encodes `StreamKind` and both direction lanes into OPEN's 32-bit `aux` field.
#[inline]
pub const fn encode_open_aux(kind: StreamKind, lanes: StreamLanes) -> u32 {
    (((kind.id() & 0x0f) as u32) << 4)
        | (((lanes.resp.id() & 0x03) as u32) << 2)
        | ((lanes.init.id() & 0x03) as u32)
}

/// Decodes OPEN's 32-bit `aux` field, returning `None` if reserved bits or IDs are invalid.
#[inline]
pub const fn decode_open_aux(aux: u32) -> Option<(StreamKind, StreamLanes)> {
    if (aux >> 8) != 0 {
        return None;
    }
    let Some(init) = LaneClass::from_id((aux & 0x03) as u8) else {
        return None;
    };
    let Some(resp) = LaneClass::from_id(((aux >> 2) & 0x03) as u8) else {
        return None;
    };
    let Some(kind) = StreamKind::from_id(((aux >> 4) & 0x0f) as u8) else {
        return None;
    };
    Some((kind, StreamLanes { init, resp }))
}

/// Decoded L1 frame borrowing or owning its payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedFrame {
    pub frame_type: FrameType,
    pub flags: u8,
    pub stream_id: u32,
    pub aux: u32,
    pub payload: Bytes,
}

/// Encodes a single L1 frame into a `Bytes` buffer.
pub fn encode_frame(
    frame_type: FrameType,
    frame_flags: u8,
    stream_id: u32,
    aux: u32,
    payload: &[u8],
) -> Result<Bytes, FrameCodecError> {
    if (frame_flags & !flags::VALID_MASK) != 0 {
        return Err(FrameCodecError::InvalidFlags(frame_flags));
    }
    let mut out = BytesMut::with_capacity(FRAME_HEADER_LEN + payload.len());
    out.put_u8(frame_type as u8);
    out.put_u8(frame_flags);
    out.put_u32(stream_id);
    out.put_u32(aux);
    out.extend_from_slice(payload);
    Ok(out.freeze())
}

/// Decodes and structurally validates an L1 frame.
pub fn decode_frame(raw: Bytes) -> Result<DecodedFrame, FrameCodecError> {
    if raw.len() < FRAME_HEADER_LEN {
        return Err(FrameCodecError::TruncatedFrame {
            len: raw.len(),
            expected: FRAME_HEADER_LEN,
        });
    }
    let raw_type = raw[0];
    let frame_type =
        FrameType::from_u8(raw_type).ok_or(FrameCodecError::UnknownFrameType(raw_type))?;
    let frame_flags = raw[1];
    if (frame_flags & !flags::VALID_MASK) != 0 {
        return Err(FrameCodecError::InvalidFlags(frame_flags));
    }
    let stream_id = u32::from_be_bytes([raw[2], raw[3], raw[4], raw[5]]);
    let aux = u32::from_be_bytes([raw[6], raw[7], raw[8], raw[9]]);

    if frame_type.is_session_frame() && stream_id != 0 {
        return Err(FrameCodecError::InvalidStreamId {
            frame_type: raw_type,
            stream_id,
        });
    }
    if !frame_type.is_session_frame() && stream_id == 0 {
        return Err(FrameCodecError::InvalidStreamId {
            frame_type: raw_type,
            stream_id,
        });
    }
    if frame_type != FrameType::Ping && (frame_flags & flags::PONG) != 0 {
        return Err(FrameCodecError::InvalidFlags(frame_flags));
    }

    Ok(DecodedFrame {
        frame_type,
        flags: frame_flags,
        stream_id,
        aux,
        payload: raw.slice(FRAME_HEADER_LEN..),
    })
}

/// Encodes a cumulative 64-bit flow credit offset (`u64be`) for a CREDIT frame payload.
#[inline]
pub fn encode_credit_payload(cumulative_bytes: u64) -> [u8; 8] {
    cumulative_bytes.to_be_bytes()
}

/// Decodes a CREDIT frame payload (8-byte `u64be`), returning `None` if invalid.
#[inline]
pub fn decode_credit_payload(payload: &[u8]) -> Option<u64> {
    let arr: [u8; 8] = payload.try_into().ok()?;
    Some(u64::from_be_bytes(arr))
}

/// Truncates a string to at most `max_chars` UTF-16 code units or bytes cleanly
/// along UTF-8 char boundaries.
fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &[u8] {
    let bytes = s.as_bytes();
    if bytes.len() <= max_bytes {
        return bytes;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &bytes[..end]
}

/// Encodes a GOAWAY payload: `[u16be code][optional UTF-8 reason <= 256 chars]`.
pub fn encode_goaway_payload(code: u16, reason: &str) -> Vec<u8> {
    let text: String = reason.chars().take(MAX_REASON_BYTES).collect();
    let text_bytes = text.as_bytes();
    let mut out = Vec::with_capacity(2 + text_bytes.len());
    out.extend_from_slice(&code.to_be_bytes());
    out.extend_from_slice(text_bytes);
    out
}

/// Decodes a GOAWAY payload, returning `None` if truncated (< 2 bytes).
pub fn decode_goaway_payload(payload: &[u8]) -> Option<(u16, String)> {
    if payload.len() < 2 {
        return None;
    }
    let code = u16::from_be_bytes([payload[0], payload[1]]);
    let reason = String::from_utf8_lossy(&payload[2..]).into_owned();
    Some((code, reason))
}

/// Encodes a CANCEL reason payload (bounded UTF-8, max 256 bytes).
pub fn encode_cancel_reason(reason: &str) -> Vec<u8> {
    if reason.is_empty() {
        return Vec::new();
    }
    truncate_utf8_bytes(reason, MAX_REASON_BYTES).to_vec()
}

/// Decodes a CANCEL reason payload (bounded to 256 bytes, lossy UTF-8).
pub fn decode_cancel_reason(payload: &[u8]) -> String {
    if payload.is_empty() {
        return String::new();
    }
    let slice = &payload[..payload.len().min(MAX_REASON_BYTES)];
    String::from_utf8_lossy(slice).into_owned()
}

/// Splits a message into one or more encoded L1 frames using the `MORE` flag.
/// Every produced frame has total length `<= FRAME_HEADER_LEN + max_payload`.
pub fn fragment_message(
    frame_type: FrameType,
    stream_id: u32,
    aux: u32,
    message: &[u8],
    max_payload: usize,
    fin: bool,
    max_message_bytes: usize,
) -> Result<Vec<Bytes>, FrameCodecError> {
    if max_payload == 0 {
        return Err(FrameCodecError::InvalidMaxPayload);
    }
    if message.len() > max_message_bytes {
        return Err(FrameCodecError::MessageTooLarge {
            len: message.len(),
            limit: max_message_bytes,
        });
    }
    let fin_flag = if fin { flags::FIN } else { 0 };
    if message.len() <= max_payload {
        return Ok(vec![encode_frame(
            frame_type, fin_flag, stream_id, aux, message,
        )?]);
    }
    let mut frames = Vec::with_capacity(message.len().div_ceil(max_payload));
    let mut off = 0;
    while off < message.len() {
        let end = (off + max_payload).min(message.len());
        let is_last = end == message.len();
        let frame_flags = if is_last { fin_flag } else { flags::MORE };
        frames.push(encode_frame(
            frame_type,
            frame_flags,
            stream_id,
            aux,
            &message[off..end],
        )?);
        off = end;
    }
    Ok(frames)
}

/// Concatenates a sequence of chunks into a single `Bytes`.
pub fn concat_chunks(chunks: &[Bytes], total_bytes: usize) -> Bytes {
    match chunks.len() {
        0 => Bytes::new(),
        1 => chunks[0].clone(),
        _ => {
            let mut out = BytesMut::with_capacity(total_bytes);
            for chunk in chunks {
                out.extend_from_slice(chunk);
            }
            out.freeze()
        }
    }
}
