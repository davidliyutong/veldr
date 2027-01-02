//! A machine namespace assembled from the signed distribution. Service
//! discovery is independent of whether an extension process exists.
use crate::{activation::Listeners, session::Supervisor, Result};
use base64::{
    engine::general_purpose::{STANDARD_NO_PAD, STANDARD_PAD_INDIFFERENT},
    Engine,
};
use machine_io::assets::{atomic_write, reap_interrupted, temporary, Assets};
use machine_sys::service::uid;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    env,
    ffi::CStr,
    fs,
    io::{self, Read, Write},
    os::unix::fs::{symlink, DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime},
};
use terminal_service::environment::Environments;
use tokio::task::JoinHandle;

pub struct Namespace<'a> {
    pub factory: crate::CommandFactory,
    pub build: &'a str,
    pub slug: &'a str,
    pub version: &'a str,
    pub target: &'a str,
    pub instance: &'a str,
    pub host_id: String,
    pub home: PathBuf,
    pub base: PathBuf,
    pub host: PathBuf,
    pub run: PathBuf,
    pub executable: PathBuf,
    pub installation: PathBuf,
    pub record: &'a [u8],
    pub payload: &'static [u8],
}

#[derive(Deserialize)]
struct Distribution {
    prefix: String,
    holder: String,
    links: Vec<String>,
    sockets: Vec<String>,
    linked: Vec<String>,
    api: String,
    platforms: Vec<String>,
    services: std::collections::HashMap<String, crate::endpoint::Descriptor>,
}

pub struct Services {
    pub run: PathBuf,
    pub launcher: crate::Launcher,
    pub(crate) endpoints: std::collections::HashMap<String, crate::endpoint::Service>,
    pub(crate) files: machine_io::files::Files,
    pub(crate) packages: Arc<package_store::Store>,
    pub(crate) info: Value,
    pub(crate) terminal: terminal_service::Service,
    pub(crate) env: Environments,
    pub(crate) executable: PathBuf,
    installation: PathBuf,
    active_paths: Vec<PathBuf>,
    dist: Distribution,
    slug: String,
}

fn string(field: &[libc::c_char]) -> String {
    let buf: Vec<_> = field
        .iter()
        .take_while(|c| **c != 0)
        .map(|c| *c as u8)
        .collect();
    String::from_utf8_lossy(&buf).into_owned()
}
fn uname() -> io::Result<libc::utsname> {
    let mut data = std::mem::MaybeUninit::uninit();
    if unsafe { libc::uname(data.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { data.assume_init() })
}

fn user() -> String {
    let mut pwd = std::mem::MaybeUninit::uninit();
    let mut ptr = std::ptr::null_mut();
    let mut buf = vec![0; 16384];
    if unsafe {
        libc::getpwuid_r(
            uid(),
            pwd.as_mut_ptr(),
            buf.as_mut_ptr(),
            buf.len(),
            &mut ptr,
        )
    } == 0
        && !ptr.is_null()
    {
        return unsafe { CStr::from_ptr((*ptr).pw_name) }
            .to_string_lossy()
            .into_owned();
    }
    env::var("USER").unwrap_or_default()
}

fn shell(home: &Path) -> Vec<String> {
    #[derive(Deserialize)]
    struct Config {
        shell: Vec<String>,
    }
    let dir = env::var_os("XDG_CONFIG_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    let config = dir.join("herdr-core/config.toml");
    if let Ok(file) = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(config)
    {
        let mut text = String::new();
        if file
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() <= 1 << 20)
            && file.take(1 << 20).read_to_string(&mut text).is_ok()
        {
            if let Ok(cfg) = toml::from_str::<Config>(&text) {
                if cfg.shell.first().is_some_and(|s| !s.is_empty()) {
                    return cfg.shell;
                }
            }
        }
    }
    let mut argv = vec![env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/sh".into())];
    if cfg!(target_os = "macos") {
        argv.push("-l".into());
    }
    argv
}

fn public_host_key(name: &str) -> bool {
    name.strip_prefix("ssh_host_")
        .and_then(|s| s.strip_suffix("_key.pub"))
        .is_some_and(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}
fn fingerprint(text: &str) -> Option<String> {
    let blob = STANDARD_PAD_INDIFFERENT
        .decode(text.split_whitespace().nth(1)?)
        .ok()?;
    (blob.len() >= 16).then(|| format!("SHA256:{}", STANDARD_NO_PAD.encode(Sha256::digest(blob))))
}

fn fingerprints() -> BTreeSet<String> {
    let mut keys = BTreeSet::new();
    let Ok(files) = fs::read_dir("/etc/ssh") else {
        return keys;
    };
    let mut files: Vec<_> = files.flatten().map(|e| e.path()).collect();
    files.sort();
    for path in files {
        if !path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(public_host_key)
        {
            continue;
        }
        let Ok(text) = fs::read_to_string(path) else {
            continue;
        };
        if let Some(key) = fingerprint(&text) {
            keys.insert(key);
        }
        if keys.len() == 8 {
            break;
        }
    }
    keys
}

pub fn command(role: &str, args: &[String]) -> Option<i32> {
    match role {
        "term-env" => Some(terminal_service::environment::exec(
            args.first().map_or("", String::as_str),
            || shell(&PathBuf::from(env::var_os("HOME").unwrap_or_default())),
        )),
        _ => None,
    }
}

pub struct Running {
    _listeners: Listeners,
    tasks: Vec<JoinHandle<()>>,
}
impl Drop for Running {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

impl Services {
    pub fn open(n: Namespace<'_>) -> Result<Arc<Self>> {
        let assets = Assets::open(n.record, n.payload)?;
        let mut dist: Distribution = serde_json::from_slice(
            assets
                .bytes("machine-services.bin")?
                .ok_or("missing machine service manifest")?,
        )?;
        if dist.linked.iter().collect::<BTreeSet<_>>().len() != dist.linked.len() {
            return Err("duplicate plugin declaration".into());
        }
        if dist.links.iter().any(|s| {
            s.is_empty()
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        }) {
            return Err("invalid command name".into());
        }
        let explicit = |suffix: &str| {
            env::var_os(format!("{}{suffix}", dist.prefix))
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        };
        let namespace = if n.instance.is_empty() {
            n.slug.to_owned()
        } else {
            format!("{}-{}", n.slug, n.instance)
        };
        let db = n.base.join(format!("termcore-{}.db", n.host_id));
        let mut active_paths = vec![
            n.host.clone(),
            db.clone(),
            db.with_extension("db-wal"),
            db.with_extension("db-shm"),
        ];
        if let Some(build) = n.installation.parent().filter(|dir| {
            dir.parent()
                .and_then(Path::file_name)
                .is_some_and(|s| s == "agent")
        }) {
            active_paths.push(build.to_owned());
        }
        let terminal = terminal_service::Service::new(terminal_service::Config {
            home: n.home.clone(),
            run: n.run.clone(),
            db,
            log: n.host.join("termcore.log"),
            prefix: dist.prefix.clone(),
            session: format!("{namespace}-{}", n.host_id),
            instance: n.instance.to_owned(),
            host_id: n.host_id.clone(),
            version: format!("internal-{}", n.version),
            binary: assets.executable(&n.host, "termcore", explicit("TERMCORE_BIN"))?,
            holder: assets.executable(&n.host, &dist.holder, explicit("HOLDER_BIN"))?,
            legacy: assets.executable(&n.host.join("hc"), "herdr-core", None)?,
        });
        let mut info = json!({"pid":std::process::id(),"version":n.version,"os":if cfg!(target_os="macos"){"darwin"}else{"linux"},
            "arch":if cfg!(target_arch="aarch64"){"arm64"}else{"amd64"},"hostname":string(&uname()?.nodename),"user":user(),
            "home":n.home,"data_dir":n.base,"run_dir":n.run,"upload_dir":n.base.join("uploads"),"shell":shell(&n.home),"cli_dir":n.base.join("bin")});
        if n.target.ends_with("-musl") {
            info["libc"] = "musl".into();
        }
        let keys = fingerprints();
        if !keys.is_empty() {
            info["host_keys"] = json!(keys);
        }
        Ok(Arc::new(Self {
            launcher: crate::Launcher::new(&n),
            endpoints: dist
                .services
                .drain()
                .map(|(id, d)| (id, crate::endpoint::Service::new(d)))
                .collect(),
            run: n.run,
            files: machine_io::files::Files::new(&n.home, &n.base, &n.host, n.slug),
            packages: package_store::Store::new(
                &n.host,
                &dist.linked,
                n.target,
                &dist.platforms,
                &dist.api,
            )?,
            info,
            terminal,
            env: Environments::default(),
            dist,
            slug: n.slug.into(),
            executable: n.executable,
            installation: n.installation,
            active_paths,
        }))
    }
    pub async fn preflight(&self) -> Result<bool> {
        Ok(self.terminal.preflight().await?)
    }
    pub async fn activate(
        self: &Arc<Self>,
        supervisor: Supervisor,
        handover: bool,
    ) -> Result<Running> {
        if let Err(e) = self.terminal.adopt(handover).await {
            if handover {
                return Err(e.into());
            }
            eprintln!("service adoption: {e}");
        }
        let listeners = Listeners::publish(supervisor, &self.dist.sockets)?;
        let env = self.env.publish(&self.run)?;
        if let Err(e) = self.link_cli() {
            eprintln!("command link: {e}");
        }
        let active_paths = self.active_paths.clone();
        let files = self.files.clone();
        let packages = self.packages.clone();
        let collect = tokio::spawn(async move {
            loop {
                let paths = active_paths.clone();
                let _ = tokio::task::spawn_blocking(move || mark_in_use(&paths)).await;
                if let Err(error) = files.collect().await {
                    eprintln!("staging retention: {error}");
                }
                if let Err(error) = packages.collect().await {
                    eprintln!("package retention: {error}");
                }
                tokio::time::sleep(Duration::from_secs(3600)).await;
            }
        });
        let node = self.clone();
        let mut retire_rx = self.terminal.retire_rx();
        let maintain = tokio::spawn(async move {
            loop {
                if *retire_rx.borrow() {
                    return;
                }
                tokio::select! {
                    biased;
                    res = retire_rx.changed() => {
                        if res.is_err() || *retire_rx.borrow() {
                            return;
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                }
                if *retire_rx.borrow() {
                    return;
                }
                node.terminal.maintain().await;
            }
        });
        Ok(Running {
            _listeners: listeners,
            tasks: vec![env, maintain, collect],
        })
    }
    pub async fn retire(&self) {
        self.terminal.retire().await;
        self.env.retire();
    }
    fn link_cli(&self) -> io::Result<()> {
        let dir = Path::new(self.info["cli_dir"].as_str().unwrap());
        if let Err(e) = fs::DirBuilder::new().mode(0o700).create(dir) {
            if e.kind() != io::ErrorKind::AlreadyExists {
                return Err(e);
            }
        }
        let meta = dir.symlink_metadata()?;
        if !meta.is_dir() || meta.uid() != uid() || meta.mode() & 0o022 != 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        // A shared home may serve different operating systems and architectures.
        // The launcher stays identical on all hosts, the symlink is per platform.
        reap_interrupted(dir);
        let sys = uname()?;
        let platform = format!("{}-{}", string(&sys.sysname), string(&sys.machine));
        let exe = self
            .installation
            .canonicalize()
            .unwrap_or_else(|_| self.installation.clone());
        publish_command(dir, &self.slug, &platform, &exe)?;
        for suffix in &self.dist.links {
            publish_command(dir, &format!("{}-{suffix}", self.slug), &platform, &exe)?;
        }
        Ok(())
    }
}

// Other hosts age these paths by modification time. The node can serve for
// weeks without starting an extension host. Do not create a missing database.
fn mark_in_use(paths: &[PathBuf]) {
    let now = SystemTime::now();
    for path in paths {
        let Ok(file) = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
        else {
            continue;
        };
        if file
            .metadata()
            .is_ok_and(|m| m.uid() == uid() && (m.is_dir() || (m.is_file() && m.nlink() == 1)))
        {
            let _ = file.set_modified(now);
        }
    }
}

fn publish_command(dir: &Path, name: &str, platform: &str, exe: &Path) -> io::Result<()> {
    let link = dir.join(format!("{name}-{platform}"));
    if fs::read_link(&link).as_deref().ok() != Some(exe) {
        let tmp = temporary(dir)?;
        symlink(exe, &tmp)?;
        fs::rename(&tmp, link).inspect_err(|_| {
            let _ = fs::remove_file(tmp);
        })?;
    }
    let path = dir.join(name);
    let script = b"#!/bin/sh\nexec \"$0-$(uname -s)-$(uname -m)\" \"$@\"\n";
    if path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() == script.len() as u64 && m.mode() & 0o777 == 0o700)
        && fs::read(&path)? == script
    {
        return Ok(());
    }
    atomic_write(&path, 0o700, |file| file.write_all(script), |_| Ok(()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_reports_only_openssh_host_key_fingerprints() {
        assert!(public_host_key("ssh_host_ed25519_key.pub"));
        for name in [
            "ssh_host_ed25519_key",
            "authorized_keys",
            "ssh_host_foo_key.pub.bak",
        ] {
            assert!(!public_host_key(name));
        }
        let key="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICy+ptpqRdtV802acpc+GKEc8h9V3mNKyLJNgrQtg7tI root@box";
        assert_eq!(
            fingerprint(key).as_deref(),
            Some("SHA256:JyyutlTR7iGTjw2rtgkCWuVAs8lv7uw6gX7fzVtKLdI")
        );
        for invalid in [
            "",
            "ssh-ed25519",
            "ssh-ed25519 not*base64",
            "ssh-ed25519 AAAA",
        ] {
            assert_eq!(fingerprint(invalid), None);
        }
    }
}
