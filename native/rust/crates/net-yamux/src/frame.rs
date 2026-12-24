//! Wire framing for HashiCorp yamux v0.1.x (12-byte big-endian header).

use crate::error::YamuxError;

/// Yamux wire protocol version (v0).
pub const VERSION: u8 = 0;

/// Fixed yamux frame header size in bytes.
pub const HEADER_LEN: usize = 12;

/// Initial per-stream receive/send window (256 KiB per HashiCorp yamux spec).
pub const INITIAL_WINDOW: u32 = 256 * 1024;

/// Frame type constants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameType {
    Data = 0,
    WindowUpdate = 1,
    Ping = 2,
    GoAway = 3,
}

impl FrameType {
    pub fn from_u8(v: u8) -> Result<Self, YamuxError> {
        match v {
            0 => Ok(Self::Data),
            1 => Ok(Self::WindowUpdate),
            2 => Ok(Self::Ping),
            3 => Ok(Self::GoAway),
            other => Err(YamuxError::Protocol(format!(
                "invalid message type {other}"
            ))),
        }
    }
}

/// Yamux header flag bits.
pub mod flags {
    pub const SYN: u16 = 0x0001;
    pub const ACK: u16 = 0x0002;
    pub const FIN: u16 = 0x0004;
    pub const RST: u16 = 0x0008;
}

/// Yamux GOAWAY reason codes.
pub mod goaway {
    pub const NORMAL: u32 = 0;
    pub const PROTOCOL_ERROR: u32 = 1;
    pub const INTERNAL_ERROR: u32 = 2;
}

/// Decoded 12-byte big-endian yamux frame header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameHeader {
    pub version: u8,
    pub frame_type: FrameType,
    pub flags: u16,
    pub stream_id: u32,
    pub length: u32,
}

impl FrameHeader {
    pub const fn new(frame_type: FrameType, flags: u16, stream_id: u32, length: u32) -> Self {
        Self {
            version: VERSION,
            frame_type,
            flags,
            stream_id,
            length,
        }
    }

    /// Encodes the header into a 12-byte big-endian array.
    pub fn encode(&self) -> [u8; HEADER_LEN] {
        let mut out = [0u8; HEADER_LEN];
        out[0] = self.version;
        out[1] = self.frame_type as u8;
        out[2..4].copy_from_slice(&self.flags.to_be_bytes());
        out[4..8].copy_from_slice(&self.stream_id.to_be_bytes());
        out[8..12].copy_from_slice(&self.length.to_be_bytes());
        out
    }

    /// Decodes and validates a 12-byte big-endian header.
    pub fn decode(raw: &[u8; HEADER_LEN]) -> Result<Self, YamuxError> {
        let version = raw[0];
        if version != VERSION {
            return Err(YamuxError::Protocol(format!(
                "invalid protocol version {version}"
            )));
        }
        let frame_type = FrameType::from_u8(raw[1])?;
        let flags = u16::from_be_bytes([raw[2], raw[3]]);
        let stream_id = u32::from_be_bytes([raw[4], raw[5], raw[6], raw[7]]);
        let length = u32::from_be_bytes([raw[8], raw[9], raw[10], raw[11]]);
        Ok(Self {
            version,
            frame_type,
            flags,
            stream_id,
            length,
        })
    }
}
