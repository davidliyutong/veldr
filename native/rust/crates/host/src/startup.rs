use crate::{cache::Cache, Image, Result};
use serde_json::json;
use std::{
    env,
    io::{Read, Write},
    path::Path,
    process::Command,
    time::Duration,
};

pub fn launch(
    image: &Image<'static>,
    cache: &Cache,
    exe: &Path,
    args: &[String],
    role: &str,
    build: &str,
) -> Result<i32> {
    let verify = role == "verify-host";
    let supervised = matches!(role, "serve" | "plugin" | "desktop");
    let context = json!({"protocol":1,"role":role,"supervised":supervised,"parent":std::process::id(),"build":build,"version":image.version,"target":image.target,
        "executable":cache.core,"installation":exe,"argv0":args[0]});
    if supervised {
        let launch = Launcher {
            image: *image,
            context,
            role: role.to_owned(),
            args: args[1..].to_vec(),
            build: build.to_owned(),
            source: cache.source.try_clone()?,
        };
        let first = launch.spawn(cache, 0)?;
        return crate::hub::serve(first, launch);
    }
    let mut cmd = command(cache);
    cmd.args(&args[1..]);
    let message = format!("{context}\n");
    let reply = format!("1 {role} {build}\n");
    start(cmd, cache, message.as_bytes(), reply.as_bytes(), verify)
}

pub fn command(cache: &Cache) -> Command {
    let mut cmd = Command::new(&cache.runtime);
    for (k, _) in env::vars_os() {
        let name = k.to_string_lossy().to_ascii_uppercase();
        if name.starts_with("BUN_") || name == "NODE_OPTIONS" || name == "NODE_PATH" {
            cmd.env_remove(k);
        }
    }
    cmd
}

pub struct Launcher {
    pub image: Image<'static>,
    pub role: String,
    source: std::fs::File,
    context: serde_json::Value,
    args: Vec<String>,
    build: String,
}

#[cfg(unix)]
pub type Workspace = (std::process::Child, std::os::unix::net::UnixStream);

#[cfg(windows)]
pub type Workspace = (
    std::process::Child,
    (std::process::ChildStdout, std::process::ChildStdin),
);

impl Launcher {
    pub fn watches_parent(&self) -> bool {
        self.role == "serve"
            && self
                .args
                .iter()
                .take_while(|s| s.as_str() != "--")
                .any(|s| s == "--parent-stdio")
    }
    fn spawn(&self, cache: &Cache, generation: u64) -> Result<Workspace> {
        let mut context = self.context.clone();
        context["generation"] = generation.into();
        let mut cmd = command(cache);
        cmd.args(&self.args);
        let message = format!("{context}\n");
        let reply = format!("1 {} {}\n", self.role, self.build);
        #[cfg(unix)]
        {
            if self.watches_parent() || self.role == "desktop" {
                cmd.stdin(std::process::Stdio::null());
            }
            if self.role == "desktop" {
                cmd.stdout(std::process::Stdio::null());
            }
            let (parent, child) = control(&mut cmd, cache, message.as_bytes())?;
            checked_spawn(cmd, parent, child, reply.as_bytes())
        }
        #[cfg(windows)]
        {
            windows_spawn(cmd, message.as_bytes(), reply.as_bytes())
        }
    }
    pub fn restart(&self, generation: u64) -> Result<Workspace> {
        let mut source = self.source.try_clone()?;
        let cache = crate::cache::open(&self.image, &mut source, &self.build);
        #[cfg(unix)]
        crate::release_pages(self.image.bytes);
        self.spawn(&cache?, generation)
    }
}

#[cfg(unix)]
fn control(
    cmd: &mut Command,
    cache: &Cache,
    message: &[u8],
) -> Result<(
    std::os::unix::net::UnixStream,
    std::os::unix::net::UnixStream,
)> {
    use std::os::{
        fd::AsRawFd,
        unix::{net::UnixStream, process::CommandExt},
    };
    let (mut parent, child) = UnixStream::pair()?;
    let control = child.as_raw_fd();
    let lease = cache.lease.as_raw_fd();
    cmd.env("CORE_CONTROL_FD", control.to_string());
    unsafe {
        cmd.pre_exec(move || {
            for fd in [control, lease] {
                if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    parent.write_all(message)?;
    Ok((parent, child))
}

#[cfg(unix)]
fn checked_spawn(
    mut cmd: Command,
    mut parent: std::os::unix::net::UnixStream,
    child: std::os::unix::net::UnixStream,
    reply: &[u8],
) -> Result<Workspace> {
    parent.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut process = cmd.spawn()?;
    drop(child);
    let mut ack = vec![0; reply.len()];
    if parent.read_exact(&mut ack).is_err() || ack != reply {
        let _ = process.kill();
        let _ = process.wait();
        return Err("host handshake failed".into());
    }
    Ok((process, parent))
}

#[cfg(unix)]
fn start(
    mut cmd: Command,
    cache: &Cache,
    message: &[u8],
    reply: &[u8],
    verify: bool,
) -> Result<i32> {
    use std::os::unix::process::CommandExt;
    let (parent, child) = control(&mut cmd, cache, message)?;
    // Keep the launcher's PID, stdio, readiness descriptors and process group.
    if !verify {
        return Err(cmd.exec().into());
    }
    let (mut process, _) = checked_spawn(cmd, parent, child, reply)?;
    if !process.wait()?.success() {
        return Err("host probe failed".into());
    }
    println!("host-ok");
    Ok(0)
}

#[cfg(windows)]
fn windows_spawn(mut cmd: Command, message: &[u8], reply: &[u8]) -> Result<Workspace> {
    use std::{os::windows::process::CommandExt, process::Stdio, sync::mpsc, thread};
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
    let mut input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap();
    let (send, recv) = mpsc::channel();
    let mut ack = vec![0; reply.len()];
    thread::spawn(move || {
        if output.read_exact(&mut ack).is_ok() {
            let _ = send.send((ack, output));
        }
    });
    let handshake = input
        .write_all(message)
        .ok()
        .and_then(|_| recv.recv_timeout(Duration::from_secs(10)).ok());
    let Some((_, output)) = handshake.filter(|(ack, _)| ack == reply) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err("host handshake failed".into());
    };
    Ok((child, (output, input)))
}

#[cfg(windows)]
fn start(cmd: Command, cache: &Cache, message: &[u8], reply: &[u8], verify: bool) -> Result<i32> {
    use std::{io, thread};
    let _lease = &cache.lease;
    let (mut child, (mut output, mut input)) = windows_spawn(cmd, message, reply)?;
    if !verify {
        thread::spawn(move || {
            let _ = io::copy(&mut io::stdin(), &mut input);
        });
        io::copy(&mut output, &mut io::stdout())?;
    }
    let status = child.wait()?;
    if verify && status.success() {
        println!("host-ok")
    }
    Ok(status.code().unwrap_or(1))
}
