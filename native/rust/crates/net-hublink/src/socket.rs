//! Local management and Noise share exactly one private listener. Only a
//! direct, same-user connection with an explicit management prefix can
//! have the management capability. A relay can never select that variant.
use crate::{
    detect_relay_prefix, encode_length_prefixed, spawn_byte_stream_transport_watched,
    ByteStreamCloseHandle, ByteStreamOptions, FramingError, L0Transport, TransportKind,
    LENGTH_PREFIX_BYTES, MIN_MAX_MESSAGE,
};
use bytes::{Bytes, BytesMut};
use std::{
    fs, io,
    os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, Ordering},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::{mpsc, oneshot},
    task::JoinSet,
    time::timeout,
};

const TIMEOUT: Duration = Duration::from_secs(5);
const MANAGEMENT: &[u8] = b"HLCTRL\x01\x00";
const MAX_OWNER_BYTES: usize = 16 * 1024 + MANAGEMENT.len();
static SERIAL: AtomicU32 = AtomicU32::new(0);

pub enum Incoming {
    Management { message: Bytes, reply: Reply },
    Session { relayed: bool, socket: Connection },
}

pub struct Reply(UnixStream);
impl Reply {
    pub async fn send(mut self, message: &[u8]) -> io::Result<()> {
        let data =
            encode_length_prefixed(message, Some(MIN_MAX_MESSAGE)).map_err(io::Error::other)?;
        timeout(TIMEOUT, async {
            self.0.write_all(&data).await?;
            self.0.shutdown().await
        })
        .await?
    }
}

pub struct Connection {
    stream: UnixStream,
    prefix: Bytes,
}
impl Connection {
    pub fn attach(self) -> Result<(L0Transport, ByteStreamCloseHandle), FramingError> {
        let (read, write) = self.stream.into_split();
        let mut opts = ByteStreamOptions::new(TransportKind::Socket);
        opts.initial_bytes = self.prefix;
        // Once framed, bulk data can no longer yield to terminal events.
        // Leave at most one scheduler burst ahead of the socket writer.
        opts.high_water_mark =
            crate::mux::DEFAULT_SINGLE_PIPE_BULK_BURST * (opts.max_message + LENGTH_PREFIX_BYTES);
        opts.low_water_mark = opts.high_water_mark / 2;
        spawn_byte_stream_transport_watched(read, write, opts)
    }
}

async fn classify(mut stream: UnixStream) -> io::Result<Incoming> {
    let (relayed, mut prefix) = detect_relay_prefix(&mut stream).await?;
    if !relayed {
        // The prefix detector can consume the entire first frame and
        // part of the next. Read only missing bytes and preserve the rest.
        let mut bytes = BytesMut::from(prefix.as_ref());
        if bytes.len() < 4 {
            let offset = bytes.len();
            bytes.resize(4, 0);
            stream.read_exact(&mut bytes[offset..]).await?;
        }
        let length = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
        if length > MIN_MAX_MESSAGE {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if (MANAGEMENT.len() + 1..=MAX_OWNER_BYTES).contains(&length) {
            if bytes.len() < 4 + length {
                let offset = bytes.len();
                bytes.resize(length + 4, 0);
                stream.read_exact(&mut bytes[offset..]).await?;
            }
            if bytes[4..length + 4].starts_with(MANAGEMENT) {
                return Ok(Incoming::Management {
                    message: bytes.freeze().slice(4 + MANAGEMENT.len()..length + 4),
                    reply: Reply(stream),
                });
            }
        }
        prefix = bytes.freeze();
    }
    Ok(Incoming::Session {
        relayed,
        socket: Connection { stream, prefix },
    })
}

/// Removing a listener must not remove another generation's socket, or
/// close an already authenticated connection.
pub struct Binding {
    path: PathBuf,
    identity: (u64, u64),
    _stop: oneshot::Sender<()>,
}
impl Drop for Binding {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.path).is_ok_and(|m| (m.dev(), m.ino()) == self.identity) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub fn listen(path: &Path, limit: usize) -> io::Result<(Binding, mpsc::Receiver<Incoming>)> {
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let parent = fs::symlink_metadata(dir)?;
    if !parent.is_dir() || parent.mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "private socket directory required",
        ));
    }
    if let Ok(m) = fs::symlink_metadata(path) {
        if !m.file_type().is_socket() || m.uid() != parent.uid() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "not an owned socket",
            ));
        }
    }
    let tmp = dir.join(format!(
        ".{:08x}",
        std::process::id().rotate_left(12) ^ SERIAL.fetch_add(1, Ordering::Relaxed)
    ));
    let listener = UnixListener::bind(&tmp)?;
    let (stop, mut cancelled) = oneshot::channel();
    let meta = fs::symlink_metadata(&tmp)?;
    let mut binding = Binding {
        path: tmp,
        identity: (meta.dev(), meta.ino()),
        _stop: stop,
    };
    let uid = meta.uid();
    if uid != parent.uid() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    fs::set_permissions(&binding.path, fs::Permissions::from_mode(0o600))?;
    fs::rename(&binding.path, path)?;
    binding.path = path.to_owned();
    let limit = limit.clamp(1, 4096);
    let (tx, rx) = mpsc::channel(limit);
    tokio::spawn(async move {
        let mut pending = JoinSet::new();
        loop {
            tokio::select! {
                biased;
                _=&mut cancelled =>break,
                _=tx.closed()=>break,
                _=pending.join_next(),if !pending.is_empty()=>{},
                accepted=listener.accept(),if pending.len()<limit=>{
                    match accepted {
                        Ok((socket,_)) if socket.peer_cred().is_ok_and(|cred|cred.uid()==uid)=>{
                            let sender=tx.clone();
                            pending.spawn(async move{
                                if let Ok(Ok(incoming))=timeout(TIMEOUT,classify(socket)).await{
                                    let _=sender.send(incoming).await;
                                }
                            });
                        }
                        Ok(_)=>{},
                        Err(_)=>tokio::time::sleep(Duration::from_millis(50)).await,
                    }
                }
            }
        }
    });
    Ok((binding, rx))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{L0Event, LaneClass, DIAL_RELAY_MAGIC};

    #[tokio::test]
    async fn only_a_direct_local_command_can_receive_a_management_reply() {
        // The transport does not decode the owner's payload.
        let payload = b"opaque owner message";
        let frame = encode_length_prefixed(&[MANAGEMENT, payload].concat(), None).unwrap();
        for relay in [true, false] {
            let (mut client, peer) = UnixStream::pair().unwrap();
            let read = tokio::spawn(classify(peer));
            if relay {
                client.write_all(&DIAL_RELAY_MAGIC[..2]).await.unwrap();
                tokio::task::yield_now().await;
                client.write_all(&DIAL_RELAY_MAGIC[2..]).await.unwrap();
            }
            client.write_all(&frame).await.unwrap();
            client.write_all(&frame).await.unwrap();
            match read.await.unwrap().unwrap() {
                Incoming::Management { message, reply } => {
                    assert!(!relay);
                    assert_eq!(message, &payload[..]);
                    reply.send(&message).await.unwrap();
                    let mut data = vec![];
                    client.read_to_end(&mut data).await.unwrap();
                    assert_eq!(data, encode_length_prefixed(payload, None).unwrap());
                }
                Incoming::Session { relayed, socket } => {
                    assert!(relay && relayed);
                    let (mut transport, _) = socket.attach().unwrap();
                    for _ in 0..2 {
                        assert!(
                            matches!(transport.events.recv().await,Some(L0Event::Message{lane:LaneClass::Control,payload,..}) if payload==frame[4..])
                        );
                    }
                }
            }
        }
    }
}
