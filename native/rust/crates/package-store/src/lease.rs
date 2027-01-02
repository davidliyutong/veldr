//! One release lease per transport, including during staging. Native file
//! locks cover the interval in which two node generations share the cache.
use super::{
    catalog::{digest, Catalog, Module},
    invalid, private, Artifact, Store,
};
use machine_sys::service::lock_file;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime},
};

pub(super) type Selected = Mutex<HashSet<PathBuf>>;

pub(super) struct Release {
    pub module: Module,
    pub directory: PathBuf,
    _lock: File,
}

pub(super) struct Selection {
    pub owner: String,
    pub entries: BTreeMap<String, Release>,
    pub directory: PathBuf,
    pub selected: Arc<Selected>,
    _lock: File,
}

fn mkdir(dir: &Path) -> io::Result<()> {
    if let Err(e) = fs::DirBuilder::new().mode(0o700).create(dir) {
        if e.kind() != io::ErrorKind::AlreadyExists {
            return Err(e);
        }
    }
    private(dir)
}

fn directories(path: &Path) -> io::Result<Vec<PathBuf>> {
    private(path)?;
    let mut result = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            result.push(entry.path());
        }
    }
    Ok(result)
}
fn named_digest(dir: &Path) -> bool {
    dir.file_name().and_then(|n| n.to_str()).is_some_and(digest)
}
fn lease(path: &Path) -> io::Result<File> {
    let f = lock_file(&path.join(".lease"))?;
    f.try_lock_shared()?;
    Ok(f)
}

impl Store {
    pub(super) fn prepare(&self, catalog: Catalog) -> io::Result<(Selection, Vec<Artifact>)> {
        mkdir(&self.root)?;
        let directory = self.root.join(&catalog.owner);
        // A collector must not unlink the owner between mkdir and lease acquisition.
        let owner = {
            let _root_change = change(&self.root)?;
            mkdir(&directory)?;
            lease(&directory)?
        };
        let _changes = change(&directory)?;
        let selected = {
            let mut owners = self.owners.lock().unwrap();
            owners.retain(|_, selected| selected.strong_count() != 0);
            let selected = owners.entry(catalog.owner.clone()).or_default();
            selected.upgrade().unwrap_or_else(|| {
                let active = Arc::<Selected>::default();
                *selected = Arc::downgrade(&active);
                active
            })
        };
        let mut next = Selection {
            owner: catalog.owner,
            entries: BTreeMap::new(),
            directory,
            selected,
            _lock: owner,
        };
        let mut artifacts = Vec::new();
        for module in catalog.entries {
            let mut dir = next.directory.clone();
            for part in [&module.id, &module.version, &module.digest] {
                dir.push(part);
                mkdir(&dir)?;
            }
            let lock = lease(&dir)?;
            mkdir(&dir.join("cache"))?;
            artifacts.push(Artifact {
                id: module.id.clone(),
                path: dir.join("machine.mjs"),
                size: module.size,
                integrity: module.integrity.clone(),
                platform: None,
            });
            if let Some(native) = module.native.get(&self.platform) {
                let parent = dir.join("native");
                mkdir(&parent)?;
                artifacts.push(Artifact {
                    id: module.id.clone(),
                    path: parent.join(format!("{}-{}.node", module.id, &native.integrity[..16])),
                    size: native.size,
                    integrity: native.integrity.clone(),
                    platform: Some(self.platform.clone()),
                });
            }
            next.entries.insert(
                module.id.clone(),
                Release {
                    module,
                    directory: dir,
                    _lock: lock,
                },
            );
        }
        drop(_changes);
        let mut missing = Vec::new();
        for artifact in artifacts {
            artifact.validate()?;
            if !artifact.cached()? {
                missing.push(artifact);
            }
        }
        missing.sort_by_key(|f| f.platform.is_some());
        Ok((next, missing))
    }

    pub(super) fn reap(&self, now: SystemTime) -> io::Result<()> {
        if !self.root.try_exists()? {
            return Ok(());
        }
        for dir in directories(&self.root)? {
            if !named_digest(&dir) {
                continue;
            }
            let _root_change = change(&self.root)?;
            if !dir.try_exists()? {
                continue;
            }
            let age = now
                .duration_since(dir.symlink_metadata()?.modified()?)
                .unwrap_or_default();
            if age > Duration::from_secs(30 * 86400) {
                let lock = lock_file(&dir.join(".lease"))?;
                if lock.try_lock().is_ok() {
                    fs::remove_dir_all(&dir)?;
                }
            }
        }
        Ok(())
    }
}

// Only directory mutations are serialized. Neither hashing nor waiting
// for a remote sender can hold the change lock.
fn change(dir: &Path) -> io::Result<File> {
    let f = lock_file(&dir.join(".change"))?;
    f.lock()?;
    Ok(f)
}

impl Selection {
    pub fn program(&self, id: &str, hash: &str, action: &str) -> io::Result<Value> {
        let p = self
            .entries
            .get(id)
            .filter(|p| p.module.digest == hash && p.module.service.is_none())
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        if !p.module.actions.iter().any(|name| name == action) {
            return Err(invalid());
        }
        Ok(json!({"directory":p.directory,"module":p.module}))
    }
    pub fn commit(&self) -> io::Result<()> {
        File::open(&self.directory)?.set_modified(SystemTime::now())?;
        *self.selected.lock().unwrap() = self
            .entries
            .values()
            .map(|entry| entry.directory.clone())
            .collect();
        Ok(())
    }
}

// The selection is already committed. Retry cleanup on the next sync.
pub(super) fn prune(dir: &Path, selected: &Selected) {
    if let Err(error) = remove_obsolete(dir, selected) {
        eprintln!("package retention: {error}");
    }
}

fn remove_obsolete(dir: &Path, selected: &Selected) -> io::Result<()> {
    private(dir)?;
    let _changes = change(dir)?;
    let keep = selected.lock().unwrap().clone();
    for id in directories(dir)? {
        for version in directories(&id)? {
            for release in directories(&version)? {
                if !named_digest(&release) || keep.contains(&release) {
                    continue;
                }
                private(&release)?;
                let lock = lock_file(&release.join(".lease"))?;
                if lock.try_lock().is_ok() {
                    fs::remove_dir_all(release)?;
                }
            }
            let _ = fs::remove_dir(version);
        }
        let _ = fs::remove_dir(id);
    }
    Ok(())
}
