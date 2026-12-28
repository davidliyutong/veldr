// Keep the runtime address identical to shared/host/{hostid,hostdirs}.ts.
// In particular, resolving HOME itself must work before the instance exists.
use crate::{hash, Result};
use std::{env, path::PathBuf};

pub fn home() -> Result<PathBuf> {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = PathBuf::from(env::var_os(name).ok_or(format!("missing {name}"))?);
    if !home.is_absolute() {
        return Err(format!("{name} must be absolute").into());
    }
    Ok(home)
}

#[cfg(target_os = "linux")]
fn machine_id() -> Option<Vec<u8>> {
    ["/etc/machine-id", "/var/lib/dbus/machine-id", "/etc/hostid"]
        .iter()
        .find_map(|file| {
            let bytes = std::fs::read(file).ok()?;
            let id = std::str::from_utf8(&bytes)
                .map(|s| s.trim().as_bytes())
                .unwrap_or_else(|_| bytes.trim_ascii());
            (1..=256).contains(&id.len()).then(|| id.to_vec())
        })
}

#[cfg(target_os = "macos")]
fn machine_id() -> Option<Vec<u8>> {
    use std::{
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    let mut child = Command::new("/usr/sbin/ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    while child.try_wait().ok()?.is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(3));
    }
    String::from_utf8(child.wait_with_output().ok()?.stdout)
        .ok()?
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once('=')?;
            (name.trim() == "\"IOPlatformUUID\"")
                .then(|| value.trim().trim_matches('"').as_bytes().to_vec())
        })
}

#[cfg(windows)]
pub fn host_id() -> String {
    hash(env::var("COMPUTERNAME").unwrap_or_default().as_bytes())[..16].to_owned()
}

#[cfg(unix)]
fn identity() -> Option<&'static [u8]> {
    static ID: std::sync::OnceLock<Option<Vec<u8>>> = std::sync::OnceLock::new();
    ID.get_or_init(|| machine_id().filter(|id| !id.is_empty()))
        .as_deref()
}

#[cfg(unix)]
fn hostname() -> String {
    let mut buf = [0u8; 256];
    unsafe {
        libc::gethostname(buf.as_mut_ptr().cast(), buf.len());
    }
    let text = String::from_utf8_lossy(buf.split(|b| *b == 0).next().unwrap());
    let name: String = text
        .trim()
        .chars()
        .take(128)
        .map(|c| match c {
            'İ' => 'i',
            'K' => 'k',
            '_' | '.' | '-' => c,
            c if c.is_ascii_alphanumeric() => c.to_ascii_lowercase(),
            _ => '_',
        })
        .collect();
    let name = name.trim_matches('.');
    if name.is_empty() {
        "localhost".into()
    } else {
        name.into()
    }
}

#[cfg(unix)]
pub fn host_id() -> String {
    if let Some(id) = identity() {
        return hash(&[b"host id\0".as_slice(), id].concat())[..8].into();
    }
    let name = hostname();
    if name.len() <= 24 {
        name
    } else {
        hash(format!("host name\0{name}").as_bytes())[..8].into()
    }
}

pub fn base(slug: &str, instance: &str) -> Result<PathBuf> {
    if !valid(instance) {
        return Err("invalid instance".into());
    }
    Ok(home()?.join(if instance.is_empty() {
        format!(".{slug}")
    } else {
        format!(".{slug}-{instance}")
    }))
}

// The id stays stable across hostname changes. An older entry with the
// same machine-id suffix may still contain live sockets and logs.
#[cfg(unix)]
pub fn host_dir(slug: &str, instance: &str) -> Result<PathBuf> {
    use std::{
        fs,
        os::unix::fs::{DirBuilderExt, MetadataExt},
        time::SystemTime,
    };
    let dir = base(slug, instance)?;
    let root = dir.join("hosts");
    let ensure = |p: &std::path::Path| -> Result<()> {
        if let Err(e) = fs::DirBuilder::new().mode(0o700).create(p) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(e.into());
            }
        }
        let m = p.symlink_metadata()?;
        if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o022 != 0 {
            return Err(format!("unsafe directory {}", p.display()).into());
        }
        Ok(())
    };
    ensure(&dir)?;
    ensure(&root)?;
    let mut selected = root.join(hostname());
    if let Some(id) = identity() {
        let key = host_id();
        let suffix = format!(
            "-{}",
            &hash(&[b"store host\0".as_slice(), id].concat())[..8]
        );
        selected = root.join(&key);
        let mut most_recent = None;
        for entry in fs::read_dir(&root)?.take(4096) {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if name != key
                && !(name.len() > suffix.len()
                    && name.len() <= 137
                    && !name.starts_with('.')
                    && name.ends_with(&suffix)
                    && name.bytes().all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || b"_.-".contains(&c)
                    }))
            {
                continue;
            }
            let path = entry.path();
            let written = [path.clone(), path.join("node.log")]
                .iter()
                .filter_map(|p| p.symlink_metadata().ok()?.modified().ok())
                .max()
                .unwrap_or(SystemTime::UNIX_EPOCH);
            if most_recent
                .is_none_or(|stamp| written > stamp || (written == stamp && path < selected))
            {
                selected = path;
                most_recent = Some(written);
            }
        }
    }
    ensure(&selected)?;
    Ok(selected)
}

#[cfg(unix)]
pub fn run(slug: &str, instance: &str) -> Result<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    let home = home()?;
    let base = base(slug, instance)?;
    let real = home
        .canonicalize()
        .unwrap_or(home)
        .join(base.file_name().unwrap());
    let digest = hash(real.as_os_str().as_encoded_bytes());
    let uid = unsafe { libc::getuid() };
    let runtime = PathBuf::from(format!("/run/user/{uid}"));
    let dir = if runtime
        .symlink_metadata()
        .is_ok_and(|m| m.is_dir() && m.uid() == uid && m.mode() & 0o077 == 0)
    {
        runtime.join(format!(
            "{}-{}",
            &base.file_name().unwrap().to_string_lossy()[1..],
            &digest[..8]
        ))
    } else {
        base.join(format!("run-{}", host_id()))
    };
    if dir.as_os_str().len() + 12 > if cfg!(target_os = "macos") { 103 } else { 107 } {
        return Ok(PathBuf::from(format!(
            "/tmp/.{slug}-{uid}-{}-{}",
            host_id(),
            &digest[..20]
        )));
    }
    Ok(dir)
}

pub fn valid(instance: &str) -> bool {
    instance.len() <= 32
        && instance
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
