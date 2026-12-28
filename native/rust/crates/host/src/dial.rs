// A successful hello consumes exactly one line. The buffered reader owns any
// following yamux bytes until the relay finishes.
use crate::{paths, Image, Result};
use serde::{Deserialize, Serialize};
use std::{
    env,
    fs::{File, OpenOptions},
    io::{self, BufRead, BufReader, Write},
    os::{
        fd::{AsFd, AsRawFd},
        unix::{
            fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
            net::UnixStream,
            process::CommandExt,
        },
    },
    path::Path,
    process::{self, Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant, SystemTime},
};

#[derive(Serialize, Deserialize, Debug, Clone)]
pub(crate) struct Node {
    pub build: String,
    pub version: String,
    pub exe_time: f64,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
}

fn version(v: &str) -> Option<(u64, u64, u64, u64, i64)> {
    let v = v.strip_prefix('v').unwrap_or(v);
    let (v, dirty) = match v.split_once("-dirty") {
        None => (v, -1),
        Some((v, s)) => (
            v,
            s.strip_prefix(['.', '-'])
                .and_then(|n| n.parse().ok())
                .filter(|n| (1..=9007199254740991).contains(n))
                .unwrap_or(0),
        ),
    };
    let (v, count) = match v.split_once('-') {
        None => (v, 0),
        Some((v, after)) => {
            let (count, hash) = after.split_once("-g")?;
            if hash.is_empty() {
                return None;
            }
            (v, count.parse().ok()?)
        }
    };
    let mut parts = v.split('.');
    let result = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        count,
        dirty,
    );
    parts.next().is_none().then_some(result)
}

impl Node {
    pub fn newer(&self, other: &Self) -> bool {
        if self.build == other.build {
            return false;
        }
        match (version(&self.version), version(&other.version)) {
            (Some(a), Some(b)) if a != b => a > b,
            _ => self.exe_time > other.exe_time,
        }
    }
}

#[derive(Deserialize)]
struct Reply {
    ok: bool,
    node: Option<Node>,
    error: Option<String>,
}

pub fn connect(
    socket: &Path,
    hello: &[u8],
    timeout: Duration,
) -> Result<(BufReader<UnixStream>, Node)> {
    let raw = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)?;
    raw.connect_timeout(&socket2::SockAddr::unix(socket)?, timeout)
        .map_err(|e| format!("connect {}: {e}", socket.display()))?;
    let mut stream: UnixStream = raw.into();
    if machine_sys::peer_cred(stream.as_raw_fd())?.uid != unsafe { libc::geteuid() } {
        return Err("node socket belongs to another user".into());
    }
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|e| format!("set write deadline: {e}"))?;
    stream
        .write_all(hello)
        .map_err(|e| format!("send node hello: {e}"))?;
    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    let deadline = Instant::now() + timeout;
    loop {
        reader
            .get_ref()
            .set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))
            .map_err(|e| format!("set read deadline: {e}"))?;
        let bytes = reader
            .fill_buf()
            .map_err(|e| format!("read node hello: {e}"))?;
        if bytes.is_empty() {
            return Err("node closed before hello".into());
        }
        let n = bytes
            .iter()
            .position(|&b| b == b'\n')
            .map_or(bytes.len(), |i| i + 1);
        if line.len() + n > 1 << 20 {
            return Err("node hello too large".into());
        }
        line.extend_from_slice(&bytes[..n]);
        reader.consume(n);
        if line.last() == Some(&b'\n') {
            break;
        }
    }
    let reply: Reply = serde_json::from_slice(&line)?;
    if !reply.ok {
        return Err(reply
            .error
            .unwrap_or_else(|| "node rejected hello".into())
            .into());
    }
    Ok((reader, reply.node.ok_or("missing node identity")?))
}

fn launch(
    outer: &File,
    exe: &Path,
    instance: &str,
    takeover: bool,
    run: &Path,
) -> Result<process::Child> {
    let log = run.join("node.log");
    if log
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 1 << 20)
    {
        std::fs::rename(&log, run.join("node.old.log"))?;
    }
    let output = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(log)?;
    let log = output.metadata()?;
    if !log.is_file()
        || log.uid() != unsafe { libc::geteuid() }
        || log.nlink() != 1
        || log.mode() & 0o077 != 0
    {
        return Err("invalid node log".into());
    }
    let selected = outer.metadata()?;
    let installed = exe.symlink_metadata()?;
    if selected.ino() != installed.ino() || selected.dev() != installed.dev() {
        return Err("machine build replaced during launch".into());
    }
    #[cfg(target_os = "linux")]
    let exe = Path::new("/proc/self/exe");
    let mut cmd = Command::new(exe);
    cmd.args(["node", "--instance", instance])
        .current_dir(paths::home()?)
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(output);
    if takeover {
        cmd.arg("--takeover");
    }
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(cmd.spawn()?)
}

fn negotiate(
    image: &Image,
    me: &Node,
    outer: &File,
    exe: &Path,
    instance: &str,
    client: &str,
) -> Result<BufReader<UnixStream>> {
    let run = paths::run(image.slug, instance)?;
    let socket = run.join("node.sock");
    let mut hello = serde_json::json!({"op":"serve","node":me});
    if !client.is_empty() {
        hello["client"] = client.into();
    }
    if let Ok(ssh) = env::var("SSH_CONNECTION") {
        hello["ssh_connection"] = ssh.into();
    }
    let hello = format!("{hello}\n");
    let dial = |timeout| connect(&socket, hello.as_bytes(), timeout);
    let secure = || -> Result<()> {
        let m = run.symlink_metadata()?;
        if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
            return Err("unsafe node runtime directory".into());
        }
        Ok(())
    };
    if !run.try_exists()? {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&run)?;
    }
    secure()?;
    let timeout = Duration::from_secs(10);
    if let Ok((conn, node)) = dial(timeout) {
        if !me.newer(&node) {
            return Ok(conn);
        }
    }
    // Serialize contenders and repeat the probe under the lock. A losing
    // dialer must never request takeover of a just-published newer build.
    let lock = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(run.join("dial.lock"))?;
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match lock.try_lock() {
            Ok(()) => break,
            Err(std::fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(20))
            }
            Err(e) => return Err(e.into()),
        }
    }
    let takeover = match dial(timeout) {
        Ok((conn, node)) if !me.newer(&node) => return Ok(conn),
        Ok(_) => true,
        Err(_) => false,
    };
    let host = paths::host_dir(image.slug, instance)?;
    let mut child = launch(outer, exe, instance, takeover, &host)?;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let last = left.is_zero();
        match dial(left.clamp(Duration::from_millis(100), timeout)) {
            Ok((conn, node)) if last || !me.newer(&node) => return Ok(conn),
            Err(e) if last => {
                return Err(format!("no node answers on {}: {e}", socket.display()).into())
            }
            _ => (),
        }
        if let Some(status) = child.try_wait()? {
            if !status.success() {
                return Err(format!(
                    "node exited with {status}, see {}",
                    host.join("node.log").display()
                )
                .into());
            }
        }
        thread::sleep(Duration::from_millis(30));
    }
}

extern "C" fn end(_: libc::c_int) {
    unsafe { libc::_exit(0) }
}

// Linux std::io::copy may splice a socket into a pipe and hold the pipe
// lock while waiting for the next frame. A request/reply peer can then
// block reading the preceding reply. Bound each transfer explicitly.
fn pump(mut source: impl io::Read, mut target: impl io::Write) -> io::Result<()> {
    let mut buf = [0u8; 65536];
    loop {
        let count = source.read(&mut buf)?;
        if count == 0 {
            return Ok(());
        }
        target.write_all(&buf[..count])?;
    }
}

fn relay(reader: BufReader<UnixStream>) -> Result<()> {
    // A one-reply control connection may have closed already. macOS
    // rejects setsockopt on it, so clear deadlines only on a live relay.
    reader.get_ref().set_read_timeout(None)?;
    reader.get_ref().set_write_timeout(None)?;
    for sig in [libc::SIGTERM, libc::SIGHUP, libc::SIGINT] {
        unsafe {
            libc::signal(sig, end as *const () as libc::sighandler_t);
        }
    }
    let writer = reader.get_ref().try_clone()?;
    let (tx, rx) = mpsc::channel();
    let other = tx.clone();
    thread::spawn(move || {
        let result = pump(io::stdin().lock(), &writer);
        let _ = writer.shutdown(std::net::Shutdown::Write);
        let _ = tx.send(result.is_ok());
    });
    thread::spawn(move || {
        // Stdout's line buffering must not retain binary frames.
        let out = File::from(io::stdout().as_fd().try_clone_to_owned().unwrap());
        let _ = pump(reader, out);
        let _ = other.send(false);
    });
    if rx.recv()? {
        let _ = rx.recv_timeout(Duration::from_secs(300));
    }
    Ok(())
}

pub fn run(image: &Image, build: &str, outer: &File, exe: &Path, args: &[String]) -> Result<i32> {
    let mut client = "";
    let mut probe = false;
    let mut instance = "";
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--probe" {
            probe = true;
            continue;
        }
        if matches!(arg.as_str(), "--takeover" | "--terminal-core") {
            continue;
        }
        let (key, value) = match arg.split_once('=') {
            Some(pair) => pair,
            None => match args.next() {
                Some(s) if !s.starts_with('-') => (arg.as_str(), s.as_str()),
                _ => {
                    eprintln!("invalid node dial argument: {arg}");
                    return Ok(2);
                }
            },
        };
        match key {
            "--instance" => instance = value,
            "--client" => client = value,
            _ => {
                eprintln!("unknown node dial flag: {key}");
                return Ok(2);
            }
        }
    }
    if !paths::valid(instance) {
        return Err("invalid instance name".into());
    }
    if probe {
        let socket = paths::run(image.slug, instance)?.join("node.sock");
        let (_, node) = connect(&socket, b"{\"op\":\"probe\"}\n", Duration::from_secs(5))?;
        println!(
            "@node={}",
            node.generation.ok_or("missing listener identity")?
        );
        return Ok(0);
    }
    let me = Node {
        generation: None,
        build: build[..12].to_owned(),
        version: image.version.to_owned(),
        exe_time: outer
            .metadata()?
            .modified()?
            .duration_since(SystemTime::UNIX_EPOCH)?
            .as_nanos() as f64,
        pid: Some(process::id()),
    };
    relay(negotiate(image, &me, outer, exe, instance, client)?)?;
    Ok(0)
}

/// An SSH command may only relay an authenticated device. Write the marker
/// before starting either byte pump, including when stdin is already full.
pub fn hub(slug: &str, args: &[String]) -> Result<i32> {
    let error = |status: i32, code: &str, message: String| {
        eprintln!("{}", serde_json::json!({"error":code,"message":message}));
        Ok(status)
    };
    let instance = match args {
        [] => "",
        [flag, value] if flag == "--instance" => value,
        [flag] if flag.starts_with("--instance=") => &flag[11..],
        _ => {
            return error(
                2,
                "invalid_args",
                format!("usage: {slug} dial [--instance NAME]"),
            )
        }
    };
    if !paths::valid(instance) {
        return error(2, "invalid_instance", "invalid instance".into());
    }
    let run = match paths::run(slug, instance) {
        Ok(dir) => dir,
        Err(e) => return error(1, "invalid_env", e.to_string()),
    };
    let path = run.join("client.sock");
    let connect = || -> Result<UnixStream> {
        let dir = run.symlink_metadata()?;
        if !dir.is_dir() || dir.uid() != unsafe { libc::geteuid() } || dir.mode() & 0o077 != 0 {
            return Err("unsafe runtime directory".into());
        }
        let sock = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)?;
        sock.connect_timeout(&socket2::SockAddr::unix(&path)?, Duration::from_secs(10))?;
        let mut peer: UnixStream = sock.into();
        if machine_sys::peer_cred(peer.as_raw_fd())?.uid != unsafe { libc::geteuid() } {
            return Err("foreign hub socket".into());
        }
        peer.write_all(&net_hublink::DIAL_RELAY_MAGIC)?;
        Ok(peer)
    };
    match connect() {
        Ok(peer) => {
            relay(BufReader::new(peer))?;
            Ok(0)
        }
        Err(e)
            if e.downcast_ref::<io::Error>().is_some_and(|e| {
                matches!(
                    e.kind(),
                    io::ErrorKind::NotFound
                        | io::ErrorKind::ConnectionRefused
                        | io::ErrorKind::NotConnected
                        | io::ErrorKind::ConnectionReset
                )
            }) =>
        {
            error(
                3,
                "hub_not_running",
                format!("no running {slug} hub found ({})", path.display()),
            )
        }
        Err(e) => error(1, "connect_failed", e.to_string()),
    }
}
