// Extensions that enforce their own preconditions grant a descriptor and
// publish the result. Ordinary transfers run entirely in machine-io.
use crate::transport::line;
use crate::transport::Stream;
use crate::Result;
use serde_json::json;
use std::{
    io::{self, SeekFrom},
    os::fd::OwnedFd,
    sync::atomic::{AtomicU64, Ordering::Relaxed},
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader, Interest},
    net::UnixStream,
};
use tokio_util::io::{InspectReader, InspectWriter};

// Session-local counts only. No filenames, addresses or frame contents.
// A transfer may carry a JSON decision across the host boundary, never a
// second data source after a descriptor or loopback grant.
#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Traffic {
    transfers: AtomicU64,
    params_bytes: AtomicU64,
    pub(super) uploads: AtomicU64,
    pub(super) downloads: AtomicU64,
    forward: AtomicU64,
    terminal_streams: AtomicU64,
    terminal_bytes: AtomicU64,
    extension_chunks: AtomicU64,
    extension_bytes: AtomicU64,
}

async fn relay<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    stream: &mut Stream,
    target: &mut S,
    total: &AtomicU64,
) -> io::Result<()> {
    let count = |bytes: &[u8]| {
        total.fetch_add(bytes.len() as u64, Relaxed);
    };
    let mut endpoint = InspectWriter::new(InspectReader::new(target, count), count);
    tokio::io::copy_bidirectional(stream, &mut endpoint).await?;
    Ok(())
}

impl Traffic {
    pub fn admit(&self, bytes: u64) {
        self.transfers.fetch_add(1, Relaxed);
        self.params_bytes.fetch_add(bytes, Relaxed);
    }

    pub async fn terminal(&self, stream: &mut Stream, socket: &mut UnixStream) -> Result<()> {
        self.terminal_streams.fetch_add(1, Relaxed);
        relay(stream, socket, &self.terminal_bytes).await?;
        Ok(())
    }
}

async fn descriptor(socket: &UnixStream) -> io::Result<std::result::Result<OwnedFd, u8>> {
    loop {
        socket.readable().await?;
        match socket.try_io(Interest::READABLE, || machine_sys::rights::receive(socket)) {
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
            res => return res,
        }
    }
}

struct Reports<W>(W);
impl<W: tokio::io::AsyncWrite + Unpin + Send> machine_io::files::Progress for Reports<W> {
    async fn refresh(&mut self, size: u64) -> io::Result<()> {
        self.0
            .write_all(format!("{{\"size\":{size}}}\n").as_bytes())
            .await
    }
}

#[derive(serde::Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum FileGrant {
    Read { offset: u64, length: u64 },
    Write { offset: u64, limit: u64 },
}

pub async fn file(socket: UnixStream, stream: &mut Stream, traffic: &Traffic) -> Result<()> {
    let fd = match descriptor(&socket).await? {
        Ok(fd) => fd,
        Err(first) => {
            // Authorization can fail before a descriptor is handed over.
            // Treat only a bounded reply as control. Do not let a streaming
            // fallback silently send file contents through the JS host.
            let mut host = BufReader::new(socket);
            let mut reply = vec![first];
            reply.extend(line(&mut host).await?);
            stream.write_all(&reply).await?;
            stream.shutdown().await?;
            let mut extra = [0; 8192];
            let n = tokio::time::timeout(std::time::Duration::from_secs(2), host.read(&mut extra))
                .await??;
            if n > 0 {
                traffic.extension_chunks.fetch_add(1, Relaxed);
                traffic.extension_bytes.fetch_add(n as u64, Relaxed);
                return Err("unexpected transfer body from machine host".into());
            }
            return Ok(());
        }
    };
    let mut host = BufReader::new(socket);
    let request: FileGrant = serde_json::from_slice(&line(&mut host).await?)?;
    let mut file = File::from_std(fd.into());
    if !file.metadata().await?.is_file() {
        return Err("not a regular file".into());
    }
    let reply = line(&mut host).await?;
    stream.write_all(&reply).await?;
    if let FileGrant::Read { offset, length } = request {
        file.seek(SeekFrom::Start(offset)).await?;
        let sent = tokio::io::copy(&mut file.take(length), stream).await?;
        traffic.downloads.fetch_add(sent, Relaxed);
        if sent != length {
            return Err("short file read".into());
        }
    } else if let FileGrant::Write { offset, limit } = request {
        stream.get_ref().bulk_window();
        // Host loss revokes the write grant even if the sender stalls. The
        // shared descriptor lock covers any outstanding blocking write.
        let result = {
            let (mut retired, writer) = tokio::io::split(&mut host);
            let mut reports = Reports(writer);
            tokio::select! {
                biased;
                _ = retired.read_u8() => return Err("upload grant retired".into()),
                result = machine_io::files::receive(&mut file, stream, offset, limit, true, &mut reports) => result,
            }
        };
        let size = file.metadata().await?.len();
        traffic
            .uploads
            .fetch_add(size.saturating_sub(offset), Relaxed);
        drop(file);
        let report = match result {
            Ok(n) if size == n => json!({"done":true,"size":size}),
            Err(e) => json!({"done":true,"size":size,"error":match e.kind(){
                io::ErrorKind::StorageFull=>"no_space",
                io::ErrorKind::FileTooLarge=>"too_large",
                io::ErrorKind::UnexpectedEof | io::ErrorKind::ConnectionReset | io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionAborted | io::ErrorKind::NotConnected | io::ErrorKind::TimedOut => "interrupted",
                _=>"io",
            }}),
            _ => json!({"done":true,"size":size,"error":"incomplete"}),
        };
        host.write_all(format!("{report}\n").as_bytes()).await?;
        let receipt = line(&mut host).await?;
        stream.write_all(&receipt).await?;
    }
    stream.shutdown().await?;
    Ok(())
}

/// The plugin validates the action before requesting the connection. The
/// control socket is the lifetime of this grant, never a data transport.
pub async fn forward(socket: UnixStream, stream: &mut Stream, traffic: &Traffic) -> Result<()> {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
    use tokio::{
        net::TcpStream,
        time::{timeout, Duration},
    };
    let mut grant = BufReader::new(socket);
    let port = timeout(Duration::from_secs(10), async {
        // The private grant is NUL + a nonzero u16 in network byte order.
        // A refusal is an opaque reply, passed back without inspecting it.
        let first = grant.read_u8().await?;
        if first != 0 {
            let refusal = line(&mut grant).await?;
            stream.write_u8(first).await?;
            stream.write_all(&refusal).await?;
            stream.shutdown().await?;
            return Ok::<_, Box<dyn std::error::Error + Send + Sync>>(None);
        }
        let port =
            std::num::NonZeroU16::new(grant.read_u16().await?).ok_or("invalid loopback grant")?;
        Ok(Some(port.get()))
    })
    .await??;
    let Some(port) = port else {
        return Ok(());
    };
    let addresses = [
        SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
    ];
    let bridge = async {
        match timeout(Duration::from_secs(5), TcpStream::connect(&addresses[..])).await {
            Ok(Ok(mut tcp)) => {
                stream.write_all(b"{\"ok\":true}\n").await?;
                relay(stream, &mut tcp, &traffic.forward).await?;
            }
            _ => {
                stream
                    .write_all(b"{\"ok\":false,\"code\":\"refused\",\"error\":\"refused\"}\n")
                    .await?;
                stream.shutdown().await?;
            }
        }
        Ok(())
    };
    tokio::select! {
        _=grant.read_u8()=>Err("forward retired".into()),
        result=bridge=>result,
    }
}
