//! Identity, locking and atomic publication for services in a private run directory.
use crate::{peer_cred, start_token};
use std::{
    fs::{self, File, OpenOptions},
    io,
    os::{
        fd::{AsRawFd, RawFd},
        unix::{
            fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
            net::UnixListener,
            process::CommandExt,
        },
    },
    path::{Path, PathBuf},
    process::Command,
};

pub fn uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}

#[derive(Debug, PartialEq, Eq, Clone)]
pub struct Identity {
    pub pid: i32,
    pub token: String,
}

impl Identity {
    pub fn peer(socket: &impl AsRawFd) -> io::Result<Self> {
        let peer = peer_cred(socket.as_raw_fd()).map_err(io::Error::other)?;
        if peer.uid != uid() || peer.pid <= 1 {
            return Err(denied());
        }
        Ok(Self {
            pid: peer.pid,
            token: start_token(peer.pid).ok_or_else(denied)?,
        })
    }

    pub fn live(&self) -> bool {
        self.pid > 1 && start_token(self.pid).as_ref() == Some(&self.token)
    }
}

pub fn lock_file(path: &Path) -> io::Result<File> {
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = f.metadata()?;
    if !m.is_file() || m.uid() != uid() || m.nlink() != 1 || m.mode() & 0o077 != 0 {
        return Err(denied());
    }
    Ok(f)
}

// Preserve the open file description across exec. The child sets CLOEXEC
// before launching descendants. Never unlock the shared flock explicitly.
pub fn inherit_lock(cmd: &mut Command, file: &File, target: RawFd) -> io::Result<()> {
    let source = file.try_clone()?;
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(source.as_raw_fd(), target) < 0
                || libc::fcntl(target, libc::F_SETFD, 0) < 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SocketId {
    pub dev: u64,
    pub ino: u64,
    change: (i64, i64),
}
impl SocketId {
    pub fn read(path: &Path) -> io::Result<Self> {
        let m = path.symlink_metadata()?;
        if !m.file_type().is_socket() || m.uid() != uid() {
            return Err(denied());
        }
        Ok(Self {
            dev: m.dev(),
            ino: m.ino(),
            change: (m.ctime(), m.ctime_nsec()),
        })
    }
    pub fn matches(&self, path: &Path) -> bool {
        Self::read(path).is_ok_and(|current| current == *self)
    }
}

pub struct PublishedSocket {
    path: PathBuf,
    id: SocketId,
}
impl PublishedSocket {
    pub fn stage(dir: &Path) -> io::Result<(Self, UnixListener)> {
        let meta = dir.symlink_metadata()?;
        if !meta.is_dir() || meta.uid() != uid() || meta.mode() & 0o077 != 0 {
            return Err(denied());
        }
        // The temporary name must fit the same Unix address budget as the final name.
        let nonce = getrandom::u64().map_err(|_| io::Error::other("random unavailable"))?;
        let path = dir.join(format!(".{:010x}", nonce & 0xff_ffff_ffff));
        let socket = UnixListener::bind(&path)?;
        let finish = || {
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
            socket.set_nonblocking(true)?;
            SocketId::read(&path)
        };
        let id = finish().inspect_err(|_| {
            let _ = fs::remove_file(&path);
        })?;
        Ok((Self { path, id }, socket))
    }
    pub fn publish(&mut self, name: &str) -> io::Result<()> {
        if !name.ends_with(".sock") || name.contains('/') || !self.current() {
            return Err(denied());
        }
        let path = self.path.with_file_name(name);
        match SocketId::read(&path) {
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        fs::rename(&self.path, &path)?;
        self.path = path;
        let id = SocketId::read(&self.path)?;
        if id.dev != self.id.dev || id.ino != self.id.ino {
            return Err(denied());
        }
        self.id = id;
        Ok(())
    }
    pub fn current(&self) -> bool {
        self.id.matches(&self.path)
    }
}

impl Drop for PublishedSocket {
    fn drop(&mut self) {
        if self.current() {
            let _ = fs::remove_file(&self.path);
        }
    }
}
