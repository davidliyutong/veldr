use machine_sys::SysError;
use napi::{Error, Status};
use net_hublink::{HandshakeError, HublinkError};
use net_quic::QuicError;
use net_rtc::RtcError;
use net_yamux::YamuxError;

/// Formats a structured error with `[code] message` prefix so TypeScript callers
/// recover exact domain error codes across the N-API boundary.
pub(crate) fn coded_error(code: &str, message: impl std::fmt::Display) -> Error {
    Error::new(Status::GenericFailure, format!("[{code}] {message}"))
}

/// Formats a POSIX `SysError` with `[sys:<errno>:<code>:<syscall>] <message>`
/// so TypeScript reconstructs exact `SysError` instances (`code`, `errno`,
/// `syscall`, `path`).
pub(crate) fn sys_error(err: SysError) -> Error {
    Error::new(
        Status::GenericFailure,
        format!("[sys:{}:{}:{}] {}", err.errno, err.code, err.syscall, err),
    )
}

pub(crate) fn quic_error(err: QuicError) -> Error {
    coded_error(err.code(), err)
}

pub(crate) fn yamux_error(err: YamuxError) -> Error {
    coded_error(err.code(), err)
}

pub(crate) fn handshake_error(err: &HandshakeError) -> Error {
    let mut meta = String::new();
    meta.push('{');
    meta.push_str(&format!(
        "\"code\":{},\"transportLost\":{}",
        serde_json_str(err.code.as_str()),
        err.transport_lost
    ));
    if err.peer.proto.is_some() || err.peer.api.is_some() || err.peer.build.is_some() {
        meta.push_str(",\"peer\":{");
        let mut first = true;
        if let Some(proto) = err.peer.proto {
            meta.push_str(&format!(
                "\"proto\":{{\"min\":{},\"max\":{}}}",
                proto.min, proto.max
            ));
            first = false;
        }
        if let Some(api) = err.peer.api {
            if !first {
                meta.push(',');
            }
            meta.push_str(&format!(
                "\"api\":{{\"min\":{},\"max\":{}}}",
                api.min, api.max
            ));
            first = false;
        }
        if let Some(ref build) = err.peer.build {
            if !first {
                meta.push(',');
            }
            meta.push_str(&format!("\"build\":{}", serde_json_str(build)));
        }
        meta.push('}');
    }
    meta.push('}');
    Error::new(
        Status::GenericFailure,
        format!("[hublink_handshake:{meta}] {}", err.message),
    )
}

pub(crate) fn hublink_error(err: HublinkError) -> Error {
    match err {
        HublinkError::Handshake(ref hs) => handshake_error(hs),
        other => coded_error("hublink_error", other),
    }
}

pub(crate) fn rtc_error(err: RtcError) -> Error {
    match err {
        RtcError::Hublink(hl) => hublink_error(hl),
        other => coded_error(other.code(), other),
    }
}

fn serde_json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            ']' => out.push_str("\\u005d"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
