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
        let context = json!({"protocol":1,"machine":true,"parent":std::process::id(),
            "version":n.version,"target":n.target,"build":n.build,
            "executable":n.executable,"installation":n.installation,"argv0":n.installation});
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
