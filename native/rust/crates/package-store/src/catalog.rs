//! The catalog is an infrastructure contract. Machine action parameters
//! never pass through it. Validate the complete selection before creating
//! directories or asking for any module bytes.
use super::{invalid, Store};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    io,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Catalog {
    pub owner: String,
    pub entries: Vec<Module>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Engines {
    host: String,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Module {
    pub id: String,
    pub version: String,
    engines: Engines,
    #[serde(skip_serializing_if = "Option::is_none")]
    api: Option<String>,
    pub digest: String,
    pub integrity: String,
    pub size: usize,
    pub actions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service: Option<bool>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub native: BTreeMap<String, Addon>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Addon {
    pub integrity: String,
    pub size: usize,
}

pub(super) fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.as_bytes()[0].is_ascii_lowercase()
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && !matches!(id, "constructor" | "con" | "prn" | "aux" | "nul")
        && !matches!(
            id.as_bytes(),
            [b'c', b'o', b'm', b'1'..=b'9'] | [b'l', b'p', b't', b'1'..=b'9']
        )
}

fn action(name: &str) -> bool {
    name.len() <= 112
        && name.split('.').all(|part| {
            !part.is_empty()
                && part.as_bytes()[0].is_ascii_alphabetic()
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        })
}

impl Catalog {
    pub fn parse(bytes: &[u8], store: &Store) -> io::Result<Self> {
        let catalog: Catalog = serde_json::from_slice(bytes)?;
        let mut ids = HashSet::new();
        if !digest(&catalog.owner) || catalog.entries.len() > 512 {
            return Err(invalid());
        }
        for entry in &catalog.entries {
            let engine = &entry.engines.host;
            if !valid_id(&entry.id)
                || !ids.insert(&entry.id)
                || store.reserved.contains(&entry.id)
                || !digest(&entry.digest)
                || !digest(&entry.integrity)
                || !(1..=8 << 20).contains(&entry.size)
                || entry.api.as_ref().is_some_and(|api| api != "workbench")
                || (entry.service.is_some()
                    && (entry.service != Some(true)
                        || entry.api.is_none()
                        || entry.actions != ["service.activate"]))
                || !(1..=128).contains(&entry.actions.len())
                || !entry.actions.iter().all(|s| action(s))
                || entry.version.len() > 128
                || semver::Version::parse(&entry.version).is_err()
                || !(1..=256).contains(&engine.len())
                || engine.trim().is_empty()
                || !node_semver::Range::parse(engine).is_ok_and(|range| range.satisfies(&store.api))
                || entry.native.iter().any(|(platform, addon)| {
                    !store.platforms.contains(platform)
                        || !digest(&addon.integrity)
                        || !(1..=16 << 20).contains(&addon.size)
                })
            {
                return Err(invalid());
            }
        }
        Ok(catalog)
    }
}
