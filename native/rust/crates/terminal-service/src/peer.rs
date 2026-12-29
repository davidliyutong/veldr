use machine_sys::service::{uid, Identity, SocketId};
use serde_json::{json, Value};
use std::{
    fs::OpenOptions,
    io::{self, Read},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    task::spawn_blocking,
    time::timeout,
};

pub async fn connect(run: &Path) -> io::Result<UnixStream> {
    let socket = timeout(
        Duration::from_secs(5),
        UnixStream::connect(run.join("hc.sock")),
    )
    .await??;
    if machine_sys::peer_cred(socket.as_raw_fd())
        .map_err(io::Error::other)?
        .uid
        != uid()
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(socket)
}

#[derive(serde::Deserialize)]
struct Metadata {
    pid: i32,
    core_id: String,
    version: String,
    socket_dev: String,
    socket_ino: String,
    digest: String,
    holder_digest: String,
}

fn metadata(path: &Path) -> io::Result<Metadata> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = file.metadata()?;
    if !m.is_file()
        || m.uid() != uid()
        || m.mode() & 0o077 != 0
        || m.nlink() != 1
        || !(1..=4096).contains(&m.len())
    {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(4097).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != m.len() {
        return Err(invalid());
    }
    Ok(serde_json::from_slice(&bytes)?)
}

pub enum Kind {
    Standalone {
        digest: String,
        holder_digest: String,
    },
    InProcess,
    Legacy,
}

pub struct Peer {
    pub identity: Identity,
    pub socket: SocketId,
    pub core_id: String,
    pub version: String,
    pub kind: Kind,
    conn: BufReader<UnixStream>,
}

pub enum Probe {
    Active(Box<Peer>),
    Absent(Option<SocketId>),
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

pub async fn probe(run: &Path) -> io::Result<Probe> {
    timeout(Duration::from_secs(5), observe(run)).await?
}

async fn observe(run: &Path) -> io::Result<Probe> {
    observe_with(run, || connect(run)).await
}

async fn observe_with<F, Fut>(run: &Path, dial: F) -> io::Result<Probe>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = io::Result<UnixStream>>,
{
    let path = run.join("hc.sock");
    let read_path = path.clone();
    let socket = match spawn_blocking(move || SocketId::read(&read_path))
        .await
        .map_err(io::Error::other)?
    {
        Ok(id) => id,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Probe::Absent(None)),
        Err(e) => return Err(e),
    };
    let stream = match dial().await {
        Ok(s) => s,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let recheck_path = path.clone();
            match spawn_blocking(move || SocketId::read(&recheck_path))
                .await
                .map_err(io::Error::other)?
            {
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    return Ok(Probe::Absent(None))
                }
                _ => return Err(e),
            }
        }
        Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => {
            let check_sock = socket.clone();
            let check_path = path.clone();
            let matched = spawn_blocking(move || check_sock.matches(&check_path))
                .await
                .map_err(io::Error::other)?;
            if matched {
                return Ok(Probe::Absent(Some(socket)));
            }
            return Err(e);
        }
        Err(e) => return Err(e),
    };
    let identity = Identity::peer(&stream)?;
    let mut conn = BufReader::new(stream);
    conn.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"hello\",\"params\":{\"framed\":true,\"generation\":1}}\n").await?;
    let mut bytes = Vec::new();
    (&mut conn)
        .take(65536)
        .read_until(b'\n', &mut bytes)
        .await?;
    if bytes.last() != Some(&b'\n') {
        return Err(invalid());
    }
    let hello: Value = serde_json::from_slice(&bytes)?;
    let result = &hello["result"];
    if result["generation"] != 1 || result["framed"] != true {
        return Err(invalid());
    }
    let check_sock = socket.clone();
    let check_path = path.clone();
    let check_id = identity.clone();
    let verified = spawn_blocking(move || check_sock.matches(&check_path) && check_id.live())
        .await
        .map_err(io::Error::other)?;
    if !verified {
        return Err(invalid());
    }
    let version = result["version"]
        .as_str()
        .filter(|v| !v.is_empty())
        .ok_or_else(invalid)?
        .to_owned();
    let core_id = result["core"]["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(invalid)?
        .to_owned();
    let internal = version.starts_with("internal-")
        || result["features"]
            .as_array()
            .is_some_and(|v| v.iter().any(|v| v == "internal"));
    let kind = if !internal {
        Kind::Legacy
    } else if result.get("termcore").is_none() {
        Kind::InProcess
    } else if result["termcore"]["pid"] == identity.pid {
        // A valid hello alone does not authorize signaling this process.
        // Check the daemon's publication even for an older build.
        let meta_path = run.join("termcore.meta");
        let check_sock = socket.clone();
        let check_path = path.clone();
        let check_id = identity.clone();
        let (meta, still_valid) = spawn_blocking(move || -> io::Result<_> {
            let meta = metadata(&meta_path)?;
            Ok((meta, check_sock.matches(&check_path) && check_id.live()))
        })
        .await
        .map_err(io::Error::other)??;
        if meta.pid != identity.pid
            || meta.core_id != core_id
            || meta.version != version
            || meta.socket_dev.parse::<u64>().ok() != Some(socket.dev)
            || meta.socket_ino.parse::<u64>().ok() != Some(socket.ino)
            || !still_valid
        {
            return Err(invalid());
        }
        Kind::Standalone {
            digest: meta.digest,
            holder_digest: meta.holder_digest,
        }
    } else {
        return Err(invalid());
    };
    Ok(Probe::Active(Box::new(Peer {
        identity,
        socket,
        core_id,
        version,
        kind,
        conn,
    })))
}

impl Peer {
    pub async fn is_current(&self, run: &Path) -> bool {
        self.with_current(run, |_| ()).await.is_some()
    }

    // Never yield to the executor between the last identity check and a signal.
    pub(super) async fn with_current<T: Send + 'static>(
        &self,
        run: &Path,
        action: impl FnOnce(libc::pid_t) -> T + Send + 'static,
    ) -> Option<T> {
        let socket = self.socket.clone();
        let identity = self.identity.clone();
        let path = run.join("hc.sock");
        spawn_blocking(move || {
            (socket.matches(&path) && identity.live()).then(|| action(identity.pid))
        })
        .await
        .ok()
        .flatten()
    }
    #[cfg(test)]
    pub(crate) fn test_dummy(stream: UnixStream, socket: SocketId) -> Self {
        Self {
            identity: Identity {
                pid: std::process::id() as i32,
                token: String::new(),
            },
            socket,
            core_id: "test-core".into(),
            version: "internal-test".into(),
            kind: Kind::Standalone {
                digest: String::new(),
                holder_digest: String::new(),
            },
            conn: BufReader::new(stream),
        }
    }
    pub async fn own(mut self) -> io::Result<UnixStream> {
        timeout(Duration::from_secs(3), self.call("core.own", json!({}))).await??;
        Ok(self.conn.into_inner())
    }
    pub async fn stop(&mut self) -> io::Result<()> {
        timeout(Duration::from_secs(5), self.call("core.stop", json!({})))
            .await?
            .map(|_| ())
    }
    pub async fn inventory(&mut self, document: &str) -> io::Result<(u64, u64)> {
        let result = timeout(
            Duration::from_secs(5),
            self.call("core.inventory", json!({"name":document})),
        )
        .await??;
        let live = result["live"].as_u64().ok_or_else(invalid)?;
        let version = result["version"].as_u64().ok_or_else(invalid)?;
        Ok((live, version))
    }
    async fn call(&mut self, method: &str, params: Value) -> io::Result<Value> {
        if !matches!(self.kind, Kind::Standalone { .. }) {
            return Err(invalid());
        }
        let request =
            serde_json::to_vec(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))?;
        let conn = &mut self.conn;
        conn.write_all(&[0; 5]).await?;
        conn.write_u32_le(request.len() as u32).await?;
        conn.write_all(&request).await?;
        let mut header = [0; 5];
        conn.read_exact(&mut header).await?;
        let len = conn.read_u32_le().await? as usize;
        if header != [0; 5] || len > 65536 {
            return Err(invalid());
        }
        let mut bytes = vec![0; len];
        conn.read_exact(&mut bytes).await?;
        let mut reply: Value = serde_json::from_slice(&bytes)?;
        if reply["id"] != 1 || !reply["result"].is_object() {
            return Err(invalid());
        }
        Ok(reply["result"].take())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tokio::net::UnixListener;

    fn temp_run() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ts-peer-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn not_found_during_connect_returns_absent_when_socket_vanished() {
        let run = temp_run();
        let _cleanup = Cleanup(run.clone());

        // Missing socket is absent.
        assert!(matches!(probe(&run).await.unwrap(), Probe::Absent(None)));

        // Socket exists for SocketId::read, then disappears before connect completes.
        let sock_path = run.join("hc.sock");
        let listener = UnixListener::bind(&sock_path).unwrap();
        drop(listener);
        let res = observe_with(&run, || {
            let path = sock_path.clone();
            async move {
                std::fs::remove_file(&path)?;
                Err(io::Error::from(io::ErrorKind::NotFound))
            }
        })
        .await
        .unwrap();
        assert!(matches!(res, Probe::Absent(None)));
    }

    #[tokio::test]
    async fn not_found_during_connect_still_errors_if_replaced_by_new_socket() {
        let run = temp_run();
        let _cleanup = Cleanup(run.clone());

        let sock_path = run.join("hc.sock");
        let first = UnixListener::bind(&sock_path).unwrap();
        drop(first);
        let mut replacement = None;
        let err = match observe_with(&run, || {
            let path = sock_path.clone();
            let slot = &mut replacement;
            async move {
                std::fs::remove_file(&path)?;
                *slot = Some(UnixListener::bind(&path)?);
                Err(io::Error::from(io::ErrorKind::NotFound))
            }
        })
        .await
        {
            Ok(_) => panic!("expected error when hc.sock is replaced"),
            Err(err) => err,
        };
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
    }

    #[tokio::test]
    async fn connection_refused_on_unchanged_socket_returns_absent_with_id() {
        let run = temp_run();
        let _cleanup = Cleanup(run.clone());

        let sock_path = run.join("hc.sock");
        let listener = UnixListener::bind(&sock_path).unwrap();
        drop(listener);
        let id = SocketId::read(&sock_path).unwrap();
        match probe(&run).await.unwrap() {
            Probe::Absent(Some(observed)) => assert_eq!(observed, id),
            _ => panic!("expected Probe::Absent(Some(id))"),
        }
    }
}
