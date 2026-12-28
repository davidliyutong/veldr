//! A signed service declaration selects an isolated TypeScript activator.
//! Cache only its verified peer identity. The activator is never in the data path.
use crate::{Result, Services};
use machine_sys::service::Identity;
use serde::Deserialize;
use std::{io, path::Path, sync::Arc, time::Duration};
use tokio::sync::{Mutex, Semaphore};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::timeout,
};

#[derive(Deserialize)]
struct Grant {
    socket: String,
    pid: i32,
    token: String,
}

impl Grant {
    async fn connect(&self, run: &Path) -> io::Result<UnixStream> {
        if self.pid <= 1 || !self.socket.ends_with(".sock") || self.socket.contains('/') {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let socket = timeout(
            Duration::from_secs(5),
            UnixStream::connect(run.join(&self.socket)),
        )
        .await??;
        let peer = Identity::peer(&socket)?;
        if peer.pid != self.pid || peer.token != self.token {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(socket)
    }
}

// Only the grant (prefixed with NUL) is typed. Forward the plugin's
// single-line response verbatim, including a refusal without a grant.
async fn frame(input: &mut BufReader<UnixStream>) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    input.take(1 << 20).read_until(b'\n', &mut bytes).await?;
    if bytes.last() != Some(&b'\n') {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Descriptor {
    socket: String,
    connect: String,
}

pub(super) struct Service {
    descriptor: Descriptor,
    grant: Mutex<Option<Grant>>,
    slots: Arc<Semaphore>,
}

impl Service {
    pub fn new(descriptor: Descriptor) -> Self {
        Self {
            descriptor,
            grant: Mutex::new(None),
            slots: Arc::new(Semaphore::new(4)),
        }
    }

    async fn activate(&self, services: &Services, id: &str, raw: &[u8]) -> Result<UnixStream> {
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| "service busy")?;
        let (mut child, mut socket) = services.launcher.service(id).await?;
        // A deferred replacement may still need the activator after it
        // yields its pipe. It is bounded by this node and its own deadline.
        tokio::spawn(async move {
            let _permit = permit;
            let _ = child.wait().await;
        });
        socket.write_all(raw).await?;
        Ok(socket)
    }

    async fn open(
        &self,
        services: &Services,
        id: &str,
        raw: &[u8],
        start: bool,
        client: &mut (impl AsyncWrite + Unpin),
    ) -> Result<Option<UnixStream>> {
        let mut cached = self.grant.lock().await;
        if let Some(previous) = cached.as_ref() {
            if let Ok(socket) = previous.connect(&services.run).await {
                client.write_all(b"{\"ok\":true,\"plugin\":{}}\n").await?;
                return Ok(Some(socket));
            }
            *cached = None;
        }
        if !start && !services.run.join(&self.descriptor.socket).try_exists()? {
            client
                .write_all(b"{\"ok\":false,\"code\":\"not_running\",\"error\":\"not_running\"}\n")
                .await?;
            client.shutdown().await?;
            return Ok(None);
        }
        let control = self.activate(services, id, raw).await?;
        let Some((socket, grant)) =
            admit(&services.run, &self.descriptor.socket, control, client).await?
        else {
            return Ok(None);
        };
        // An observer is not authorized to approve a later upgrade.
        if start {
            *cached = Some(grant);
        }
        Ok(Some(socket))
    }

    pub async fn serve(
        &self,
        services: &Services,
        id: &str,
        raw: &[u8],
        client: &mut (impl AsyncRead + AsyncWrite + Unpin),
    ) -> Result<()> {
        // Only the connect operation has a fixed infrastructure envelope.
        // Other action parameters are passed unchanged to the service.
        #[derive(Deserialize)]
        struct Operation {
            action: String,
            transfer: Option<String>,
            service_start: Option<bool>,
            params_length: Option<u64>,
            params: Option<serde::de::IgnoredAny>,
        }
        let op: Operation = serde_json::from_slice(raw)?;
        if op.action != self.descriptor.connect {
            if op.transfer.is_some() || op.service_start.is_some() {
                return Err("invalid service request".into());
            }
            let mut control = self.activate(services, id, raw).await?;
            timeout(
                Duration::from_secs(660),
                tokio::io::copy_bidirectional(client, &mut control),
            )
            .await??;
            return Ok(());
        }
        if op.transfer.as_deref() != Some("service")
            || op.params_length.is_some()
            || op.params.is_some()
        {
            return Err("invalid service envelope".into());
        }
        let start = op.service_start.ok_or("missing service policy")?;
        if let Some(mut socket) = timeout(
            Duration::from_secs(90),
            self.open(services, id, raw, start, client),
        )
        .await??
        {
            tokio::io::copy_bidirectional(client, &mut socket).await?;
        }
        Ok(())
    }
}

async fn admit(
    run: &Path,
    name: &str,
    control: UnixStream,
    client: &mut (impl AsyncWrite + Unpin),
) -> io::Result<Option<(UnixStream, Grant)>> {
    let mut control = BufReader::new(control);
    let decision = frame(&mut control).await?;
    let Some(bytes) = decision.strip_prefix(&[0]) else {
        client.write_all(&decision).await?;
        client.shutdown().await?;
        return Ok(None);
    };
    let grant: Grant = serde_json::from_slice(bytes)?;
    let reply = frame(&mut control).await?;
    drop(control);
    if grant.socket != name {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let endpoint = grant.connect(run).await?;
    client.write_all(&reply).await?;
    Ok(Some((endpoint, grant)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::UnixListener;

    #[tokio::test]
    async fn service_survives_control_exit_and_rejects_stale_grants() {
        let run = std::env::temp_dir().join(format!(
            "ms-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&run).unwrap();
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(run.clone());
        let listener = UnixListener::bind(run.join("s.sock")).unwrap();
        let pid = std::process::id() as i32;
        let token = machine_sys::start_token(pid).unwrap();
        let (mut plugin, control) = UnixStream::pair().unwrap();
        let (mut hub, mut session) = UnixStream::pair().unwrap();
        let msg = serde_json::json!({"socket":"s.sock","pid":pid,"token":token});
        plugin
            .write_all(format!("\0{msg}\nok\n").as_bytes())
            .await
            .unwrap();
        drop(plugin);
        let exchange = async {
            let (mut service, _) = listener.accept().await.unwrap();
            hub.write_all(b"\x00data").await.unwrap();
            hub.shutdown().await.unwrap();
            let mut buf = Vec::new();
            service.read_to_end(&mut buf).await.unwrap();
            assert_eq!(buf, b"\x00data");
            service.write_all(b"\xff").await.unwrap();
            service.shutdown().await.unwrap();
            buf.clear();
            hub.read_to_end(&mut buf).await.unwrap();
            assert_eq!(buf, b"ok\n\xff");
        };
        let relay = async {
            let (mut endpoint, _) = admit(&run, "s.sock", control, &mut session)
                .await
                .unwrap()
                .unwrap();
            tokio::io::copy_bidirectional(&mut session, &mut endpoint)
                .await
                .unwrap();
        };
        tokio::join!(relay, exchange);
        let mut stale: Grant = serde_json::from_value(msg).unwrap();
        stale.token.push('x');
        assert_eq!(
            stale.connect(&run).await.unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
    }
}
