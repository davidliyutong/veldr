//! Read verified files from a signed program's immutable payload. The index
//! contains offsets into the same bytes the launcher verified at startup.
use flate2::read::GzDecoder;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

const LIMIT: u64 = 256 << 20;

#[derive(Deserialize)]
struct Entry {
    name: String,
    offset: usize,
    size: usize,
    sha256: String,
}

#[derive(Deserialize)]
struct Record {
    files: Vec<Entry>,
}

pub struct Assets {
    image: &'static [u8],
    files: HashMap<String, Entry>,
    expanded: HashMap<String, String>,
}
fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

impl Assets {
    pub fn open(record: &[u8], image: &'static [u8]) -> io::Result<Self> {
        let record: Record = serde_json::from_slice(record)?;
        let mut assets = Self {
            image,
            files: HashMap::new(),
            expanded: HashMap::new(),
        };
        for entry in record.files {
            if entry.size == 0
                || entry
                    .offset
                    .checked_add(entry.size)
                    .is_none_or(|end| end > image.len())
                || assets.files.insert(entry.name.clone(), entry).is_some()
            {
                return Err(invalid());
            }
        }
        if let Some(data) = assets.bytes("embedded-digests.bin")? {
            assets.expanded = serde_json::from_slice(data)?;
        }
        Ok(assets)
    }
    pub fn bytes(&self, name: &str) -> io::Result<Option<&'static [u8]>> {
        let Some(entry) = self.files.get(name) else {
            return Ok(None);
        };
        let data = &self.image[entry.offset..entry.offset + entry.size];
        if hex::encode(Sha256::digest(data)) != entry.sha256 {
            return Err(invalid());
        }
        Ok(Some(data))
    }
    pub fn executable(
        &self,
        dir: &Path,
        name: &str,
        explicit: Option<PathBuf>,
    ) -> io::Result<Executable> {
        let key = format!("{name}.gz");
        let carried = match (self.expanded.get(&key), self.bytes(&key)?) {
            (Some(digest), Some(bytes)) => Some((digest.clone(), bytes)),
            (None, None) => None,
            _ => return Err(invalid()),
        };
        Ok(Executable {
            path: dir.join(name),
            explicit,
            carried,
        })
    }
}

#[derive(Clone)]
pub struct Executable {
    path: PathBuf,
    explicit: Option<PathBuf>,
    carried: Option<(String, &'static [u8])>,
}

fn read_digest(path: &Path) -> io::Result<String> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let before = file.metadata()?;
    if !before.is_file() || before.mode() & 0o100 == 0 || !(1..=LIMIT).contains(&before.len()) {
        return Err(invalid());
    }
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    let mut size = 0;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > LIMIT {
            return Err(invalid());
        }
        hash.update(&buf[..n]);
    }
    let stamp = |m: &fs::Metadata| {
        (
            m.dev(),
            m.ino(),
            m.len(),
            m.ctime(),
            m.ctime_nsec(),
            m.mtime(),
            m.mtime_nsec(),
        )
    };
    if before.len() != size || stamp(&before) != stamp(&path.symlink_metadata()?) {
        return Err(invalid());
    }
    Ok(hex::encode(hash.finalize()))
}

impl Executable {
    pub fn path(&self) -> &Path {
        self.explicit.as_deref().unwrap_or(&self.path)
    }
    pub fn embedded(&self) -> Option<&str> {
        self.carried.as_ref().map(|(digest, _)| digest.as_str())
    }
    pub fn installed(&self) -> Option<String> {
        read_digest(&self.path).ok()
    }
    pub fn expected(&self) -> io::Result<String> {
        if self.explicit.is_none() {
            if let Some(digest) = self.embedded() {
                return Ok(digest.to_owned());
            }
        }
        read_digest(self.path())
    }
    pub fn install(&self) -> io::Result<String> {
        let Some((digest, bytes)) = self.carried.as_ref().filter(|_| self.explicit.is_none())
        else {
            return read_digest(self.path());
        };
        if self.installed().as_ref() == Some(digest) {
            return Ok(digest.clone());
        }
        if let Some(dir) = self.path.parent() {
            reap_interrupted(dir);
        }
        atomic_write(
            &self.path,
            0o700,
            |file| {
                let decoder = GzDecoder::new(*bytes);
                let n = io::copy(&mut decoder.take(LIMIT + 1), file)?;
                if !(1..=LIMIT).contains(&n) {
                    return Err(invalid());
                }
                Ok(())
            },
            |temp| {
                if read_digest(temp)? != *digest {
                    return Err(invalid());
                }
                Ok(())
            },
        )?;
        if read_digest(&self.path)? != *digest {
            return Err(invalid());
        }
        Ok(digest.clone())
    }
}

pub fn temporary(dir: &Path) -> io::Result<PathBuf> {
    let id = getrandom::u64().map_err(|_| io::Error::other("random unavailable"))?;
    Ok(dir.join(format!(".tmp-{id:016x}")))
}

/// Only for private installation directories. A shared home may have another
/// publisher, so leave recent files and never follow a temporary symlink.
pub fn reap_interrupted(dir: &Path) {
    let Ok(files) = fs::read_dir(dir) else { return };
    for entry in files.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|s| s.strip_prefix(".tmp-")) else {
            continue;
        };
        if id.len() != 16 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let path = entry.path();
        if path.symlink_metadata().is_ok_and(|m| {
            !m.is_dir()
                && m.uid() == machine_sys::service::uid()
                && m.modified()
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|d| d.as_secs() > 3600)
        }) {
            let _ = fs::remove_file(path);
        }
    }
}

pub fn atomic_write(
    path: &Path,
    mode: u32,
    write: impl FnOnce(&mut fs::File) -> io::Result<()>,
    validate: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    let tmp = temporary(path.parent().ok_or_else(invalid)?)?;
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let publish = || {
        write(&mut f)?;
        f.flush()?;
        f.set_permissions(fs::Permissions::from_mode(mode))?;
        drop(f);
        validate(&tmp)?;
        fs::rename(&tmp, path)
    };
    publish().inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}
