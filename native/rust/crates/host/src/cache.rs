use crate::{digest, paths, Image, Result};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Seek, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

pub struct Cache {
    pub runtime: PathBuf,
    pub core: PathBuf,
    pub lease: File,
    pub source: File,
}

fn check(path: &Path, m: &fs::Metadata, dir: bool) -> Result<()> {
    let safe = if dir { m.is_dir() } else { m.is_file() };
    #[cfg(unix)]
    let safe = safe
        && m.uid() == unsafe { libc::geteuid() }
        && m.mode() & 0o077 == 0
        && (dir || m.nlink() == 1);
    #[cfg(windows)]
    let safe = safe && std::os::windows::fs::MetadataExt::file_attributes(m) & 0x400 == 0;
    if !safe {
        return Err(format!("unsafe cache entry {}", path.display()).into());
    }
    Ok(())
}

fn directory(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    let dir = &mut builder;
    #[cfg(unix)]
    dir.mode(0o700);
    if let Err(e) = dir.create(path) {
        if e.kind() != io::ErrorKind::AlreadyExists {
            return Err(e.into());
        }
    }
    check(path, &path.symlink_metadata()?, true)
}

fn options() -> OpenOptions {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    opts.mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    opts
}

fn lock(path: &Path) -> Result<File> {
    let file = options().write(true).create(true).open(path)?;
    check(path, &file.metadata()?, false)?;
    Ok(file)
}

fn publish(path: &Path, want: &str, write: impl FnOnce(&mut File) -> Result<()>) -> Result<()> {
    match path.symlink_metadata() {
        Ok(m) => {
            check(path, &m, false)?;
            #[cfg(unix)]
            if m.mode() & 0o7777 != 0o500 {
                return Err(format!("invalid executable mode on {}", path.display()).into());
            }
            if digest(&mut options().open(path)?)? == want {
                return Ok(());
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    // A PID can be reused before the one-hour cleanup grace period.
    let stamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)?
        .as_nanos();
    let tmp = path.with_extension(format!("tmp-{}-{stamp}", std::process::id()));
    let mut f = options().write(true).create_new(true).open(&tmp)?;
    let result = (|| {
        write(&mut f)?;
        f.rewind()?;
        if digest(&mut f)? != want {
            return Err("staged executable digest mismatch".into());
        }
        #[cfg(unix)]
        f.set_permissions(fs::Permissions::from_mode(0o500))?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

fn old(path: &Path, seconds: u64) -> bool {
    path.symlink_metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|m| m.elapsed().ok())
        .is_some_and(|d| d >= Duration::from_secs(seconds))
}

// The publication lock excludes new leases. A live generation holds a shared
// lease even while its installation path is atomically replaced.
fn collect(root: &Path, active: &Path, slug: &str) -> Result<()> {
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.len() != 128
            || !name.bytes().all(|b| b.is_ascii_hexdigit())
            || !entry.file_type()?.is_dir()
        {
            continue;
        }
        check(&path, &path.symlink_metadata()?, true)?;
        for f in fs::read_dir(&path)? {
            let f = f?;
            let file = f.file_name();
            if file
                .to_string_lossy()
                .split_once(".tmp-")
                .is_some_and(|(stem, pid)| {
                    matches!(stem, "core" | "runtime")
                        && pid.split_once('-').is_some_and(|(pid, stamp)| {
                            pid.parse::<u32>().is_ok() && stamp.parse::<u128>().is_ok()
                        })
                })
                && f.file_type()?.is_file()
                && old(&f.path(), 3600)
            {
                fs::remove_file(f.path())?;
            }
        }
        let lease = path.join("lease");
        if path == active || !old(&lease, 14 * 86400) {
            continue;
        }
        let guard = lock(&lease)?;
        if guard.try_lock().is_err() {
            continue;
        }
        for file in ["runtime", "core"] {
            let file = path
                .join(file)
                .with_extension(std::env::consts::EXE_EXTENSION);
            if let Ok(m) = file.symlink_metadata() {
                check(&file, &m, false)?;
                fs::remove_file(file)?;
            }
        }
        let prefix = format!("{slug}-native-");
        for entry in fs::read_dir(&path)? {
            let entry = entry?;
            let name = entry.file_name();
            if name
                .to_string_lossy()
                .strip_prefix(&prefix)
                .and_then(|s| s.strip_suffix(".node"))
                .is_some_and(|tag| tag.len() == 16 && tag.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                check(&entry.path(), &entry.path().symlink_metadata()?, false)?;
                fs::remove_file(entry.path())?;
            }
        }
        drop(guard);
        fs::remove_file(lease)?;
        fs::remove_dir(path)?;
    }
    Ok(())
}

pub fn open(image: &Image, outer: &mut File, build: &str) -> Result<Cache> {
    let mut root = paths::home()?;
    for part in [
        format!(".{}-runtime", image.slug),
        paths::host_id(),
        image.target.to_owned(),
    ] {
        root.push(part);
        directory(&root)?;
    }
    let guard = lock(&root.join("publish.lock"))?;
    guard.lock()?;
    let dir = root.join(format!("{}{build}", image.sha256));
    directory(&dir)?;
    let _ = collect(&root, &dir, image.slug);
    let lease = lock(&dir.join("lease"))?;
    lease.lock_shared()?;
    lease.set_modified(SystemTime::now())?;
    let runtime = dir
        .join("runtime")
        .with_extension(std::env::consts::EXE_EXTENSION);
    let core = dir
        .join("core")
        .with_extension(std::env::consts::EXE_EXTENSION);
    // Keep the publication lock until both private files are durable and
    // independently verified. No other generation can observe half a pair.
    std::thread::scope(|scope| -> Result<()> {
        let host = std::thread::Builder::new().spawn_scoped(scope, || {
            publish(&runtime, image.sha256, |f| Ok(f.write_all(image.bytes)?))
        })?;
        publish(&core, build, |f| {
            outer.rewind()?;
            io::copy(outer, f)?;
            f.set_modified(outer.metadata()?.modified()?)?;
            Ok(())
        })?;
        host.join().map_err(|_| "runtime verification failed")?
    })?;
    Ok(Cache {
        runtime,
        core,
        lease,
        source: outer.try_clone()?,
    })
}
