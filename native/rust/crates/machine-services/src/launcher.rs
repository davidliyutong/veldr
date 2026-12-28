//! Private bootstrap for the shared extension runtime and isolated service
//! activators. The image owner supplies a verified command for each launch.
use crate::{runtime::Namespace, Result};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::{net::UnixStream as Socket, process::CommandExt},
    },
    process::{Command, Stdio},
    sync::Arc,
};
use tokio::net::UnixStream;

pub type CommandFactory = Arc<dyn Fn() -> Result<Command> + Send + Sync>;
pub struct Launcher {
    instance: String,
    context: Value,
    factory: CommandFactory,
}

impl Launcher {
    pub(crate) fn new(n: &Namespace<'_>) -> Self {
        let context = json!({
            "protocol": 1,
            "machine": true,
            "parent": std::process::id(),
            "version": n.version,
            "target": n.target,
            "build": n.build,
            "executable": n.executable,
            "installation": n.installation,
            "argv0": n.installation,
            "hostId": n.host_id,
            "dirs": {
                "home": n.home,
                "base": n.base,
                "host": n.host,
                "run": n.run,
            },
        });
        Self {
            instance: n.instance.into(),
            context,
            factory: n.factory.clone(),
        }
    }
    pub async fn extension(&self) -> Result<(std::process::Child, UnixStream)> {
        let (mut cmd, socket) = self.command(None).await?;
        Ok((cmd.spawn()?, socket))
    }
    pub(super) async fn service(&self, id: &str) -> Result<(tokio::process::Child, UnixStream)> {
        let (cmd, socket) = self.command(Some(id)).await?;
        Ok((
            tokio::process::Command::from(cmd)
                .kill_on_drop(true)
                .spawn()?,
            socket,
        ))
    }
    async fn command(&self, id: Option<&str>) -> Result<(Command, UnixStream)> {
        let factory = self.factory.clone();
        let mut cmd = tokio::task::spawn_blocking(move || factory()).await??;
        let (parent, control) = Socket::pair()?;
        let (mut startup, bootstrap) = Socket::pair()?;
        let role = if id.is_some() {
            "machine-service"
        } else {
            "machine-host"
        };
        let mut context = self.context.clone();
        context["role"] = role.into();
        writeln!(startup, "{context}")?;
        cmd.args([role, &self.instance]);
        if let Some(id) = id {
            cmd.arg(id);
        }
        cmd.env("CORE_CONTROL_FD", bootstrap.as_raw_fd().to_string())
            .stdin(Stdio::from(OwnedFd::from(control.try_clone()?)))
            .stdout(Stdio::from(OwnedFd::from(control)));
        unsafe {
            cmd.pre_exec(move || {
                if libc::fcntl(bootstrap.as_raw_fd(), libc::F_SETFD, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        parent.set_nonblocking(true)?;
        Ok((cmd, UnixStream::from_std(parent)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tokio::io::AsyncReadExt;

    fn test_launcher() -> Launcher {
        let factory: CommandFactory = Arc::new(|| {
            let mut cmd = Command::new("/bin/sh");
            cmd.args([
                "-c",
                "IFS= read -r line <&\"$CORE_CONTROL_FD\"; printf '%s\\n' \"$line\"",
                "--",
            ]);
            Ok(cmd)
        });
        let ns = Namespace {
            factory,
            build: "a".repeat(64).leak(),
            slug: "app",
            version: "1.2.3",
            target: "darwin-arm64",
            instance: "dev",
            host_id: "565c11db".into(),
            home: PathBuf::from("/tmp/test-home"),
            base: PathBuf::from("/tmp/test-home/.app-dev"),
            host: PathBuf::from("/tmp/test-home/.app-dev/hosts/565c11db"),
            run: PathBuf::from("/tmp/test-run"),
            executable: PathBuf::from("/tmp/bin/app-core"),
            installation: PathBuf::from("/tmp/bin/app"),
            record: b"",
            payload: b"",
        };
        Launcher::new(&ns)
    }

    #[tokio::test]
    async fn control_fd_context_carries_resolved_dirs_and_host_id() {
        let launcher = test_launcher();
        let (mut ext_child, mut ext_sock) = launcher.extension().await.unwrap();
        let mut buf = Vec::new();
        ext_sock.read_to_end(&mut buf).await.unwrap();
        assert!(ext_child.wait().unwrap().success());
        let ctx: Value = serde_json::from_slice(&buf).unwrap();
        assert_eq!(ctx["role"], "machine-host");
        assert_eq!(ctx["hostId"], "565c11db");
        assert_eq!(
            ctx["dirs"],
            json!({
                "home": "/tmp/test-home",
                "base": "/tmp/test-home/.app-dev",
                "host": "/tmp/test-home/.app-dev/hosts/565c11db",
                "run": "/tmp/test-run",
            })
        );

        let (mut svc_child, mut svc_sock) = launcher.service("chat").await.unwrap();
        buf.clear();
        svc_sock.read_to_end(&mut buf).await.unwrap();
        assert!(svc_child.wait().await.unwrap().success());
        let svc_ctx: Value = serde_json::from_slice(&buf).unwrap();
        assert_eq!(svc_ctx["role"], "machine-service");
        assert_eq!(svc_ctx["hostId"], "565c11db");
        assert_eq!(svc_ctx["dirs"], ctx["dirs"]);
    }
}
