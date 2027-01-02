// @state paired-devices | Hub device ID and public key | pairing, push changes and revocation | load the registry and push targets together | commit registration or revocation before publishing it | Hub device registry
// @state-input pairing-tables | Device records and push columns belong to the current database and schema
// @state-input hub-access | Consume a matching pending request in the same transaction as registration
//! The SQLite row is the sole authority for admission. Revocation and the
//! final session install share a gate across workspace generations.
#[cfg(feature = "service")]
pub mod rpc;
use base64::{
    engine::general_purpose::{
        STANDARD_PAD_INDIFFERENT, URL_SAFE_NO_PAD, URL_SAFE_PAD_INDIFFERENT,
    },
    Engine,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, OnceLock},
};
use tokio::sync::RwLock;

pub const TABLE: &str = "paired_devices";
pub const PENDING_TABLE: &str = "access_pending_pair_requests";
pub const SUPPORTED_LAYOUT: i64 = 2;
pub const DEVICES_VERSION: i64 = 2;
pub const ACCESS_VERSION: i64 = 2;
const MAX_PAIRED_DEVICES: usize = 32;
const MAX_PENDING_PAIR_REQUESTS: usize = 16;
const PAIR_REQUEST_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_DEVICE_NAME_LEN: usize = 64;
const MAX_REMOTE_LEN: usize = 128;
const MAX_REVOKED_CACHE: usize = 256;

const DEVICES_MIGRATIONS: &[&str] = &[
    "CREATE TABLE paired_devices (
        id TEXT PRIMARY KEY,
        pubkey TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        user TEXT NOT NULL,
        device_class TEXT NOT NULL DEFAULT 'desktop',
        created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
    );
    CREATE INDEX paired_devices_user ON paired_devices (user);",
    "ALTER TABLE paired_devices ADD COLUMN push_pubkey TEXT;
    ALTER TABLE paired_devices ADD COLUMN routing_id TEXT;
    ALTER TABLE paired_devices ADD COLUMN push_enabled INTEGER NOT NULL DEFAULT 0;",
];

const ACCESS_MIGRATIONS: &[&str] = &[
    "CREATE TABLE access_grants (
        subject TEXT NOT NULL,
        tag TEXT NOT NULL,
        level TEXT NOT NULL,
        PRIMARY KEY (subject, tag)
    );
    INSERT INTO access_grants (subject, tag, level) VALUES ('*', '*', 'admin');",
    "CREATE TABLE access_users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        default_level TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE TABLE access_resource_tags (
        kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (kind, resource_id, tag)
    );
    CREATE INDEX access_resource_tags_tag ON access_resource_tags (tag);
    CREATE TABLE access_pending_pair_requests (
        id TEXT PRIMARY KEY,
        pubkey TEXT NOT NULL UNIQUE,
        device_name TEXT NOT NULL,
        device_class TEXT NOT NULL,
        remote TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
    );
    CREATE INDEX access_pending_pair_requests_expires ON access_pending_pair_requests (expires_at);",
];

type Key = [u8; 32];
type Result<T> = std::result::Result<T, &'static str>;

/// Matches ECMAScript `String.prototype.trim()` whitespace (Unicode White_Space
/// without U+0085 NEL, plus U+FEFF BOM).
fn is_js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{0085}') || c == '\u{FEFF}'
}

/// Matches ECMAScript `/[\p{Cc}\p{Cf}]/u` (Unicode General Categories Cc and Cf).
fn is_control_or_format(c: char) -> bool {
    c.is_control()
        || matches!(
            c as u32,
            0x00ad
                | 0x0600..=0x0605
                | 0x061c
                | 0x06dd
                | 0x070f
                | 0x0890..=0x0891
                | 0x08e2
                | 0x180e
                | 0x200b..=0x200f
                | 0x202a..=0x202e
                | 0x2060..=0x2064
                | 0x2066..=0x206f
                | 0xfeff
                | 0xfff9..=0xfffb
                | 0x110bd
                | 0x110cd
                | 0x13430..=0x1343f
                | 0x1bca0..=0x1bca3
                | 0x1d173..=0x1d17a
                | 0xe0001
                | 0xe0020..=0xe007f
        )
}

fn clean_label(raw: &str, max: usize) -> String {
    let stripped: String = raw.chars().filter(|&c| !is_control_or_format(c)).collect();
    stripped
        .trim_matches(is_js_whitespace)
        .chars()
        .take(max)
        .collect()
}

fn sanitize_device_name(raw: &str) -> Option<String> {
    let cleaned = clean_label(raw, MAX_DEVICE_NAME_LEN);
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn sanitize_remote(raw: &str) -> String {
    clean_label(raw, MAX_REMOTE_LEN)
}

fn validate_user(raw: &str) -> Option<&str> {
    let user = raw.trim_matches(is_js_whitespace);
    if user.is_empty()
        || user.encode_utf16().count() > 128
        || user == "*"
        || user
            .chars()
            .any(|c| is_js_whitespace(c) || (c as u32) <= 0x1f || c == '\u{007f}')
    {
        return None;
    }
    Some(user)
}

fn valid_device_class(class: &str) -> bool {
    matches!(class, "desktop" | "mobile")
}

fn valid_routing_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn key(s: &str) -> Option<Key> {
    let s = s.trim_matches(is_js_whitespace);
    if s.len() == 64 {
        let mut k = [0; 32];
        hex::decode_to_slice(s, &mut k).ok()?;
        return Some(k);
    }
    STANDARD_PAD_INDIFFERENT
        .decode(s)
        .or_else(|_| URL_SAFE_PAD_INDIFFERENT.decode(s))
        .ok()?
        .try_into()
        .ok()
}

fn random_id() -> Result<String> {
    let mut random = [0u8; 8];
    getrandom::fill(&mut random).map_err(|_| "random_unavailable")?;
    Ok(hex::encode(random))
}

type Open = dyn Fn() -> Result<Connection> + Send + Sync;

#[derive(Default)]
pub struct Registry {
    open: OnceLock<Box<Open>>,
    // Only distinguishes a recent revocation from a new pairing request.
    revoked: RwLock<VecDeque<Key>>,
}

#[derive(PartialEq, Debug)]
pub enum Identity {
    Paired { id: String, mobile: bool },
    Revoked,
    Unknown,
}

pub struct Admission<'a> {
    pub identity: Identity,
    _gate: tokio::sync::RwLockReadGuard<'a, VecDeque<Key>>,
}

fn lookup(db: &Connection, public: Key) -> Result<Identity> {
    // The registry is bounded to 32 devices. Honor every key encoding that
    // can be read from the database and never choose between duplicate IDs.
    let mut query = db
        .prepare("SELECT id,pubkey,device_class FROM paired_devices")
        .map_err(|_| "database_unavailable")?;
    let rows = query
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|_| "database_unavailable")?;
    let mut found = Identity::Unknown;
    for row in rows {
        let (id, text, class) = row.map_err(|_| "database_unavailable")?;
        if key(&text) == Some(public) {
            if id.is_empty() || found != Identity::Unknown {
                return Err("invalid_device");
            }
            found = Identity::Paired {
                id,
                mobile: class == "mobile",
            };
        }
    }
    Ok(found)
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Command {
    Prepare,
    List,
    Register {
        pubkey: String,
        name: String,
        user: String,
        device_class: String,
        now: i64,
        #[serde(default)]
        consume_pending_for_pubkey: bool,
    },
    Revoke {
        id: String,
    },
    SetPush {
        id: String,
        push_pubkey: Option<String>,
        routing_id: Option<String>,
        enabled: bool,
    },
    Touch {
        id: String,
        now: i64,
    },
    ListPending {
        now: i64,
    },
    SubmitPending {
        pubkey: String,
        device_name: String,
        device_class: String,
        #[serde(default)]
        remote: String,
        now: i64,
    },
    RejectPending {
        id: String,
        pubkey: String,
    },
    ApprovePending {
        id: String,
        user: String,
        now: i64,
    },
}

fn layout_version(db: &Connection) -> Result<i64> {
    db.query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|_| "database_unavailable")
}

fn feature_version(db: &Connection, feature: &str) -> Result<Option<i64>> {
    let ver: Option<i64> = db
        .query_row(
            "SELECT version FROM store_features WHERE feature=?",
            [feature],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| "database_unavailable")?;
    if let Some(v) = ver {
        if v < 0 {
            return Err("database_unavailable");
        }
    }
    Ok(ver)
}

fn require_writable(db: &Connection, need_devices: bool, need_access: bool) -> Result<()> {
    let layout = layout_version(db)?;
    if layout > SUPPORTED_LAYOUT {
        return Err("database_read_only");
    }
    if layout < SUPPORTED_LAYOUT {
        return Err("database_unavailable");
    }
    if need_devices {
        match feature_version(db, "devices")? {
            Some(v) if v == DEVICES_VERSION => {}
            Some(v) if v > DEVICES_VERSION => return Err("database_read_only"),
            _ => return Err("database_unavailable"),
        }
    }
    if need_access {
        match feature_version(db, "access")? {
            Some(v) if v == ACCESS_VERSION => {}
            Some(v) if v > ACCESS_VERSION => return Err("database_read_only"),
            _ => return Err("database_unavailable"),
        }
    }
    Ok(())
}

fn migrate_feature(tx: &Transaction<'_>, feature: &str, from: i64, steps: &[&str]) -> Result<()> {
    let start = usize::try_from(from).map_err(|_| "database_unavailable")?;
    for step in steps.get(start..).ok_or("database_unavailable")? {
        tx.execute_batch(step).map_err(|_| "database_unavailable")?;
    }
    let target = i64::try_from(steps.len()).map_err(|_| "database_unavailable")?;
    tx.execute(
        "INSERT INTO store_features (feature, version) VALUES (?, ?)
         ON CONFLICT (feature) DO UPDATE SET version = excluded.version",
        params![feature, target],
    )
    .map_err(|_| "database_unavailable")?;
    Ok(())
}

fn prepare(db: &mut Connection) -> Result<Value> {
    let layout = layout_version(db)?;
    if layout > SUPPORTED_LAYOUT {
        let dev_ver = feature_version(db, "devices")?.unwrap_or(0);
        if dev_ver < 1 {
            return Err("newer_database");
        }
        return Ok(json!({
            "devicesReadOnly": true,
            "accessReadOnly": true,
        }));
    }
    if layout < SUPPORTED_LAYOUT {
        return Err("database_unavailable");
    }
    let dev_ver = feature_version(db, "devices")?.unwrap_or(0);
    let acc_ver = feature_version(db, "access")?.unwrap_or(0);
    if dev_ver >= DEVICES_VERSION && acc_ver >= ACCESS_VERSION {
        return Ok(json!({
            "devicesReadOnly": dev_ver > DEVICES_VERSION,
            "accessReadOnly": acc_ver > ACCESS_VERSION,
        }));
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "database_unavailable")?;
    let layout = layout_version(&tx)?;
    if layout > SUPPORTED_LAYOUT {
        let dev_ver = feature_version(&tx, "devices")?.unwrap_or(0);
        if dev_ver < 1 {
            return Err("newer_database");
        }
        return Ok(json!({
            "devicesReadOnly": true,
            "accessReadOnly": true,
        }));
    }
    if layout < SUPPORTED_LAYOUT {
        return Err("database_unavailable");
    }
    let dev_ver = feature_version(&tx, "devices")?.unwrap_or(0);
    let acc_ver = feature_version(&tx, "access")?.unwrap_or(0);
    if dev_ver < DEVICES_VERSION {
        migrate_feature(&tx, "devices", dev_ver, DEVICES_MIGRATIONS)?;
    }
    if acc_ver < ACCESS_VERSION {
        migrate_feature(&tx, "access", acc_ver, ACCESS_MIGRATIONS)?;
    }
    tx.commit().map_err(|_| "database_unavailable")?;
    Ok(json!({
        "devicesReadOnly": dev_ver > DEVICES_VERSION,
        "accessReadOnly": acc_ver > ACCESS_VERSION,
    }))
}

fn device_json(
    id: &str,
    pubkey: &str,
    name: &str,
    user: &str,
    device_class: &str,
    created_at: i64,
    last_seen: i64,
) -> Value {
    json!({
        "id": id,
        "pubkey": pubkey,
        "user": user,
        "name": name,
        "deviceClass": device_class,
        "createdAt": created_at,
        "lastSeen": last_seen,
    })
}

fn pending_json(
    id: &str,
    pubkey: &str,
    device_name: &str,
    device_class: &str,
    remote: &str,
    created_at: i64,
    expires_at: i64,
) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("pubkey".into(), json!(pubkey));
    obj.insert("deviceName".into(), json!(device_name));
    obj.insert("deviceClass".into(), json!(device_class));
    if !remote.is_empty() {
        obj.insert("remote".into(), json!(remote));
    }
    obj.insert("createdAt".into(), json!(created_at));
    obj.insert("expiresAt".into(), json!(expires_at));
    Value::Object(obj)
}

/// Inserts or updates a paired device matching by decoded 32-byte key so legacy
/// non-canonical encodings are normalized in place instead of inserting duplicates.
fn upsert_device_tx(
    tx: &Transaction<'_>,
    k: Key,
    canonical_pubkey: &str,
    name: &str,
    user: &str,
    device_class: &str,
    now: i64,
) -> Result<Value> {
    let mut query = tx
        .prepare("SELECT id,pubkey,user,created_at FROM paired_devices")
        .map_err(|_| "database_unavailable")?;
    let rows = query
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|_| "database_unavailable")?;
    drop(query);

    let total = rows.len();
    let mut existing: Option<(String, String, i64)> = None;
    for (id, row_pubkey, row_user, created_at) in rows {
        if key(&row_pubkey) == Some(k) {
            if existing.is_some() {
                return Err("invalid_device");
            }
            existing = Some((id, row_user, created_at));
        }
    }

    if let Some((id, existing_user, created_at)) = existing {
        tx.execute(
            "UPDATE paired_devices SET pubkey=?,name=?,device_class=?,last_seen=? WHERE id=?",
            params![canonical_pubkey, name, device_class, now, id],
        )
        .map_err(|_| "database_unavailable")?;
        Ok(device_json(
            &id,
            canonical_pubkey,
            name,
            &existing_user,
            device_class,
            created_at,
            now,
        ))
    } else {
        if total >= MAX_PAIRED_DEVICES {
            return Err("limit_exceeded");
        }
        let id = random_id()?;
        tx.execute(
            "INSERT INTO paired_devices(id,pubkey,name,user,device_class,created_at,last_seen)
             VALUES(?,?,?,?,?,?,?)",
            params![id, canonical_pubkey, name, user, device_class, now, now],
        )
        .map_err(|_| "database_unavailable")?;
        Ok(device_json(
            &id,
            canonical_pubkey,
            name,
            user,
            device_class,
            now,
            now,
        ))
    }
}

fn consume_pending_by_key(tx: &Transaction<'_>, k: Key) -> Result<bool> {
    let mut query = tx
        .prepare("SELECT id,pubkey FROM access_pending_pair_requests")
        .map_err(|_| "database_unavailable")?;
    let rows = query
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|_| "database_unavailable")?;
    drop(query);

    let mut consumed = false;
    for (id, row_pubkey) in rows {
        if key(&row_pubkey) == Some(k) {
            let deleted = tx
                .execute("DELETE FROM access_pending_pair_requests WHERE id=?", [&id])
                .map_err(|_| "database_unavailable")?;
            if deleted > 0 {
                consumed = true;
            }
        }
    }
    Ok(consumed)
}

fn validate_and_set_push(
    tx: &Transaction<'_>,
    id: &str,
    push_pubkey: Option<String>,
    routing_id: Option<String>,
    enabled: bool,
) -> Result<()> {
    let device_class = tx
        .query_row(
            "SELECT device_class FROM paired_devices WHERE id=?",
            [id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|_| "database_unavailable")?;
    let Some(device_class) = device_class else {
        return Err("not_found");
    };
    if device_class != "mobile" {
        return Err("push_unavailable");
    }
    let normalized_push_key = match push_pubkey {
        Some(raw) => {
            let k = key(&raw).ok_or("invalid")?;
            Some(URL_SAFE_NO_PAD.encode(k))
        }
        None => None,
    };
    if let Some(ref rid) = routing_id {
        if !valid_routing_id(rid) || normalized_push_key.is_none() {
            return Err("invalid");
        }
    }
    if enabled && (normalized_push_key.is_none() || routing_id.is_none()) {
        return Err("invalid");
    }
    let changes = tx
        .execute(
            "UPDATE paired_devices SET push_pubkey=?,routing_id=?,push_enabled=? WHERE id=?",
            params![normalized_push_key, routing_id, i64::from(enabled), id],
        )
        .map_err(|_| "database_unavailable")?;
    if changes != 1 {
        return Err("not_found");
    }
    Ok(())
}

impl Registry {
    /// The supervisor holds the namespace lock for the process lifetime.
    pub fn bind(&self, open: impl Fn() -> Result<Connection> + Send + Sync + 'static) {
        self.open.get_or_init(|| Box::new(open));
    }

    fn connect(&self) -> Result<Connection> {
        self.open.get().ok_or("database_unavailable")?()
    }

    pub async fn check(self: &Arc<Self>, public: Key) -> Result<Admission<'_>> {
        let gate = self.revoked.read().await;
        let registry = self.clone();
        let mut identity =
            tokio::task::spawn_blocking(move || lookup(&registry.connect()?, public))
                .await
                .map_err(|_| "database_unavailable")??;
        if identity == Identity::Unknown && gate.contains(&public) {
            identity = Identity::Revoked;
        }
        Ok(Admission {
            identity,
            _gate: gate,
        })
    }

    // Run only on the storage worker. No network callback may acquire the gate
    // again. Failure before commit never publishes a changed pairing.
    // Only membership mutations (`Register`, `ApprovePending`, `Revoke`) hold
    // `self.revoked.blocking_write()`.
    fn execute(
        &self,
        db: &mut Connection,
        cmd: Command,
        disconnect: impl FnOnce(&str),
    ) -> Result<Value> {
        match cmd {
            Command::Prepare => prepare(db),
            Command::List => {
                let dev_ver = match feature_version(db, "devices")? {
                    Some(v) if v >= 1 => v,
                    _ => {
                        return Err(if layout_version(db)? > SUPPORTED_LAYOUT {
                            "newer_database"
                        } else {
                            "database_unavailable"
                        });
                    }
                };
                let extra = if dev_ver >= DEVICES_VERSION {
                    "push_pubkey,routing_id,push_enabled"
                } else {
                    "NULL,NULL,0"
                };
                let sql = format!(
                    "SELECT id,pubkey,name,user,device_class,created_at,last_seen,{extra}
                     FROM paired_devices ORDER BY created_at,id"
                );
                let mut query = db.prepare(&sql).map_err(|_| "database_unavailable")?;
                let rows = query
                    .query_map([], |r| {
                        let id: String = r.get(0)?;
                        let pubkey: String = r.get(1)?;
                        Ok(json!({
                            "id": id,
                            "pubkey": pubkey,
                            "name": r.get::<_, String>(2)?,
                            "user": r.get::<_, String>(3)?,
                            "device_class": r.get::<_, String>(4)?,
                            "created_at": r.get::<_, i64>(5)?,
                            "last_seen": r.get::<_, i64>(6)?,
                            "push_pubkey": r.get::<_, Option<String>>(7)?,
                            "routing_id": r.get::<_, Option<String>>(8)?,
                            "push_enabled": r.get::<_, i64>(9)?
                        }))
                    })
                    .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
                    .map_err(|_| "database_unavailable")?;
                Ok(Value::Array(rows))
            }
            Command::ListPending { now } => {
                let acc_ver = feature_version(db, "access")?.unwrap_or(0);
                if acc_ver < ACCESS_VERSION {
                    return Ok(Value::Array(Vec::new()));
                }
                let mut query = db
                    .prepare(
                        "SELECT id,pubkey,device_name,device_class,remote,created_at,expires_at
                         FROM access_pending_pair_requests WHERE expires_at>? ORDER BY created_at,id",
                    )
                    .map_err(|_| "database_unavailable")?;
                let rows = query
                    .query_map([now], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                            r.get::<_, i64>(5)?,
                            r.get::<_, i64>(6)?,
                        ))
                    })
                    .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
                    .map_err(|_| "database_unavailable")?;
                let mut out = Vec::with_capacity(rows.len());
                for (id, pubkey, device_name, device_class, remote, created_at, expires_at) in rows
                {
                    if !valid_device_class(&device_class) {
                        continue;
                    }
                    let Some(k) = key(&pubkey) else {
                        continue;
                    };
                    out.push(pending_json(
                        &id,
                        &hex::encode(k),
                        &device_name,
                        &device_class,
                        &remote,
                        created_at,
                        expires_at,
                    ));
                }
                Ok(Value::Array(out))
            }
            Command::SubmitPending {
                pubkey,
                device_name,
                device_class,
                remote,
                now,
            } => {
                let k = key(&pubkey).ok_or("invalid")?;
                let canonical_pubkey = hex::encode(k);
                let device_name = sanitize_device_name(&device_name).ok_or("invalid")?;
                if !valid_device_class(&device_class) {
                    return Err("invalid");
                }
                let remote = sanitize_remote(&remote);
                let default_expires = now.checked_add(PAIR_REQUEST_TTL_MS).ok_or("invalid")?;

                db.pragma_update(None, "synchronous", "FULL")
                    .map_err(|_| "database_unavailable")?;
                let tx = db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| "database_unavailable")?;
                require_writable(&tx, false, true)?;
                tx.execute(
                    "DELETE FROM access_pending_pair_requests WHERE expires_at<=?",
                    [now],
                )
                .map_err(|_| "database_unavailable")?;

                let mut query = tx
                    .prepare(
                        "SELECT id,pubkey,created_at,expires_at FROM access_pending_pair_requests",
                    )
                    .map_err(|_| "database_unavailable")?;
                let rows = query
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    })
                    .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
                    .map_err(|_| "database_unavailable")?;
                drop(query);

                let active_count = rows.len();
                let existing = rows
                    .into_iter()
                    .find(|(_, row_pubkey, _, _)| key(row_pubkey) == Some(k));

                let (id, created_at, expires_at) =
                    if let Some((existing_id, _, created_at, expires_at)) = existing {
                        tx.execute(
                            "UPDATE access_pending_pair_requests
                             SET pubkey=?,device_name=?,device_class=?,remote=? WHERE id=?",
                            params![
                                canonical_pubkey,
                                device_name,
                                device_class,
                                remote,
                                existing_id
                            ],
                        )
                        .map_err(|_| "database_unavailable")?;
                        (existing_id, created_at, expires_at)
                    } else {
                        if active_count >= MAX_PENDING_PAIR_REQUESTS {
                            return Err("pair_requests_full");
                        }
                        let id = random_id()?;
                        tx.execute(
                            "INSERT INTO access_pending_pair_requests
                             (id,pubkey,device_name,device_class,remote,created_at,expires_at)
                             VALUES(?,?,?,?,?,?,?)",
                            params![
                                id,
                                canonical_pubkey,
                                device_name,
                                device_class,
                                remote,
                                now,
                                default_expires
                            ],
                        )
                        .map_err(|_| "database_unavailable")?;
                        (id, now, default_expires)
                    };
                tx.commit().map_err(|_| "database_unavailable")?;
                Ok(pending_json(
                    &id,
                    &canonical_pubkey,
                    &device_name,
                    &device_class,
                    &remote,
                    created_at,
                    expires_at,
                ))
            }
            Command::RejectPending { id, pubkey } => {
                let k = key(&pubkey).ok_or("invalid")?;
                db.pragma_update(None, "synchronous", "FULL")
                    .map_err(|_| "database_unavailable")?;
                let tx = db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| "database_unavailable")?;
                require_writable(&tx, false, true)?;
                let existing_pubkey = tx
                    .query_row(
                        "SELECT pubkey FROM access_pending_pair_requests WHERE id=?",
                        [&id],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(|_| "database_unavailable")?;
                let Some(row_pubkey) = existing_pubkey else {
                    return Err("not_found");
                };
                if key(&row_pubkey) != Some(k) {
                    return Err("not_found");
                }
                let deleted = tx
                    .execute("DELETE FROM access_pending_pair_requests WHERE id=?", [&id])
                    .map_err(|_| "database_unavailable")?;
                if deleted != 1 {
                    return Err("not_found");
                }
                tx.commit().map_err(|_| "database_unavailable")?;
                Ok(Value::Null)
            }
            Command::SetPush {
                id,
                push_pubkey,
                routing_id,
                enabled,
            } => {
                db.pragma_update(None, "synchronous", "FULL")
                    .map_err(|_| "database_unavailable")?;
                let tx = db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| "database_unavailable")?;
                require_writable(&tx, true, false)?;
                validate_and_set_push(&tx, &id, push_pubkey, routing_id, enabled)?;
                tx.commit().map_err(|_| "database_unavailable")?;
                Ok(Value::Null)
            }
            Command::Touch { id, now } => {
                let tx = db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| "database_unavailable")?;
                require_writable(&tx, true, false)?;
                tx.execute(
                    "UPDATE paired_devices SET last_seen=? WHERE id=?",
                    params![now, id],
                )
                .map_err(|_| "database_unavailable")?;
                tx.commit().map_err(|_| "database_unavailable")?;
                Ok(Value::Null)
            }
            Command::Register {
                pubkey,
                name,
                user,
                device_class,
                now,
                consume_pending_for_pubkey,
            } => {
                let k = key(&pubkey).ok_or("invalid")?;
                let canonical_pubkey = hex::encode(k);
                let name = sanitize_device_name(&name).ok_or("invalid")?;
                let user = validate_user(&user).ok_or("invalid")?;
                if !valid_device_class(&device_class) {
                    return Err("invalid");
                }

                let mut revoked = self.revoked.blocking_write();
                db.pragma_update(None, "synchronous", "FULL")
                    .map_err(|_| "database_unavailable")?;
                let tx = db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| "database_unavailable")?;
                require_writable(&tx, true, consume_pending_for_pubkey)?;
                let consumed_pending = if consume_pending_for_pubkey {
                    consume_pending_by_key(&tx, k)?
                } else {
                    false
                };
                let device =
                    upsert_device_tx(&tx, k, &canonical_pubkey, &name, user, &device_class, now)?;
                tx.commit().map_err(|_| "database_unavailable")?;
                revoked.retain(|x| x != &k);
                Ok(json!({
                    "device": device,
                    "consumedPending": consumed_pending,
                }))
            }
            Command::ApprovePending { id, user, now } => {
                let user = validate_user(&user).ok_or("invalid")?;

                let mut revoked = self.revoked.blocking_write();
                db.pragma_update(None, "synchronous", "FULL")
                    .map_err(|_| "database_unavailable")?;
                let tx = db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| "database_unavailable")?;
                require_writable(&tx, true, true)?;
                let pending = tx
                    .query_row(
                        "SELECT pubkey,device_name,device_class
                         FROM access_pending_pair_requests WHERE id=? AND expires_at>?",
                        params![id, now],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(|_| "database_unavailable")?;
                let Some((raw_pubkey, raw_name, device_class)) = pending else {
                    return Err("not_found");
                };
                let k = key(&raw_pubkey).ok_or("invalid")?;
                let canonical_pubkey = hex::encode(k);
                let name = sanitize_device_name(&raw_name).ok_or("invalid")?;
                if !valid_device_class(&device_class) {
                    return Err("invalid");
                }
                let deleted = tx
                    .execute("DELETE FROM access_pending_pair_requests WHERE id=?", [&id])
                    .map_err(|_| "database_unavailable")?;
                if deleted != 1 {
                    return Err("not_found");
                }
                let device =
                    upsert_device_tx(&tx, k, &canonical_pubkey, &name, user, &device_class, now)?;
                tx.commit().map_err(|_| "database_unavailable")?;
                revoked.retain(|x| x != &k);
                Ok(json!({
                    "device": device,
                    "requestId": id,
                    "approvedAt": now,
                }))
            }
            Command::Revoke { id } => {
                let mut revoked = self.revoked.blocking_write();
                db.pragma_update(None, "synchronous", "FULL")
                    .map_err(|_| "database_unavailable")?;
                let tx = db
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|_| "database_unavailable")?;
                require_writable(&tx, true, false)?;
                let key_text = tx
                    .query_row(
                        "DELETE FROM paired_devices WHERE id=? RETURNING pubkey",
                        [&id],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(|_| "database_unavailable")?;
                let Some(text) = key_text else {
                    return Ok(json!({"removed": false}));
                };
                tx.commit().map_err(|_| "database_unavailable")?;
                disconnect(&id);
                if let Some(k) = key(&text) {
                    revoked.push_back(k);
                    if revoked.len() > MAX_REVOKED_CACHE {
                        revoked.pop_front();
                    }
                }
                Ok(json!({"removed": true}))
            }
        }
    }
}

/// Source-only hubs have a single in-process consumer of the committed
/// records. Installed hubs always use the registry held by the transport.
pub fn local(path: &std::path::Path, cmd: Command) -> Result<Value> {
    use rusqlite::OpenFlags;
    let mut db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| "database_unavailable")?;
    db.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|_| "database_unavailable")?;
    Registry::default().execute(&mut db, cmd, |_| {})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_raw() -> (Connection, Arc<Registry>) {
        let uri = format!(
            "file:devices-{}?mode=memory&cache=shared",
            getrandom::u64().unwrap()
        );
        let db = Connection::open(&uri).unwrap();
        db.execute_batch(
            "PRAGMA user_version=2;
             CREATE TABLE store_features(feature TEXT PRIMARY KEY,version INTEGER NOT NULL);",
        )
        .unwrap();
        let registry = Arc::new(Registry::default());
        registry.bind(move || Connection::open(&uri).map_err(|_| "database_unavailable"));
        (db, registry)
    }

    fn setup() -> (Connection, Arc<Registry>) {
        let (mut db, registry) = setup_raw();
        let state = registry
            .execute(&mut db, Command::Prepare, |_| unreachable!())
            .unwrap();
        assert_eq!(
            state,
            json!({"devicesReadOnly": false, "accessReadOnly": false})
        );
        (db, registry)
    }

    fn registration(user: &str, consume_pending_for_pubkey: bool) -> Command {
        Command::Register {
            pubkey: hex::encode([1; 32]),
            name: "phone".into(),
            user: user.into(),
            device_class: "mobile".into(),
            now: 7,
            consume_pending_for_pubkey,
        }
    }

    #[test]
    fn stale_handshake_cannot_bind_after_repairing_the_same_key() {
        let (mut db, registry) = setup();
        let original = registry
            .execute(&mut db, registration("owner", false), |_| unreachable!())
            .unwrap();
        let refresh = registry
            .execute(&mut db, registration("other", false), |_| unreachable!())
            .unwrap();
        assert_eq!(original, refresh);
        let id = original["device"]["id"].as_str().unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        {
            let admitted = rt.block_on(registry.check([1; 32])).unwrap();
            assert_eq!(
                admitted.identity,
                Identity::Paired {
                    id: id.to_owned(),
                    mobile: true
                }
            );
            assert!(registry.revoked.try_write().is_err());
        }
        let mut disconnected = false;
        registry
            .execute(&mut db, Command::Revoke { id: id.into() }, |device| {
                assert_eq!(device, id);
                assert!(registry.revoked.try_read().is_err());
                disconnected = true;
            })
            .unwrap();
        assert!(disconnected);
        assert_eq!(
            rt.block_on(registry.check([1; 32])).unwrap().identity,
            Identity::Revoked
        );
        let paired = registry
            .execute(&mut db, registration("new", false), |_| unreachable!())
            .unwrap();
        let new_id = paired["device"]["id"].as_str().unwrap();
        assert_ne!(new_id, id);
        assert_eq!(
            rt.block_on(registry.check([1; 32])).unwrap().identity,
            Identity::Paired {
                id: new_id.to_owned(),
                mobile: true
            }
        );
    }

    #[test]
    fn failed_revocation_preserves_the_pairing_and_connections() {
        let (mut db, registry) = setup();
        let paired = registry
            .execute(&mut db, registration("owner", false), |_| unreachable!())
            .unwrap();
        let id = paired["device"]["id"].as_str().unwrap();
        db.execute_batch("CREATE TRIGGER fail BEFORE DELETE ON paired_devices BEGIN SELECT RAISE(ABORT,'failed'); END;").unwrap();
        assert!(registry
            .execute(&mut db, Command::Revoke { id: id.to_owned() }, |_| panic!(
                "disconnected without commit"
            ))
            .is_err());
        assert_eq!(
            lookup(&db, [1; 32]).unwrap(),
            Identity::Paired {
                id: id.into(),
                mobile: true
            }
        );
    }

    #[test]
    fn every_check_uses_committed_rows_and_fails_closed_on_read_error() {
        let (mut db, registry) = setup();
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        registry
            .execute(&mut db, registration("owner", false), |_| unreachable!())
            .unwrap();
        assert!(matches!(
            rt.block_on(registry.check([1; 32])).unwrap().identity,
            Identity::Paired { .. }
        ));
        db.execute_batch("DELETE FROM paired_devices").unwrap();
        assert_eq!(
            rt.block_on(registry.check([1; 32])).unwrap().identity,
            Identity::Unknown
        );
        db.execute_batch("DROP TABLE paired_devices").unwrap();
        assert!(rt.block_on(registry.check([1; 32])).is_err());
    }

    #[test]
    fn non_membership_commands_do_not_block_on_revoked_read_lock() {
        let (mut db, registry) = setup();
        let paired = registry
            .execute(&mut db, registration("owner", false), |_| unreachable!())
            .unwrap();
        let id = paired["device"]["id"].as_str().unwrap().to_owned();
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let _admitted = rt.block_on(registry.check([1; 32])).unwrap();
        assert!(registry.revoked.try_write().is_err());

        // None of these commands may acquire `revoked.blocking_write()` (which
        // would deadlock on this thread while `_admitted` holds the read lock).
        assert_eq!(
            registry
                .execute(&mut db, Command::Prepare, |_| unreachable!())
                .unwrap(),
            json!({"devicesReadOnly": false, "accessReadOnly": false})
        );
        assert_eq!(
            registry
                .execute(&mut db, Command::List, |_| unreachable!())
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let pending = registry
            .execute(
                &mut db,
                Command::SubmitPending {
                    pubkey: hex::encode([2; 32]),
                    device_name: "Tablet".into(),
                    device_class: "mobile".into(),
                    remote: "127.0.0.1".into(),
                    now: 100,
                },
                |_| unreachable!(),
            )
            .unwrap();
        let pending_id = pending["id"].as_str().unwrap().to_owned();
        assert_eq!(
            registry
                .execute(
                    &mut db,
                    Command::ListPending { now: 100 },
                    |_| unreachable!()
                )
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );
        registry
            .execute(
                &mut db,
                Command::RejectPending {
                    id: pending_id,
                    pubkey: hex::encode([2; 32]),
                },
                |_| unreachable!(),
            )
            .unwrap();
        registry
            .execute(
                &mut db,
                Command::SetPush {
                    id: id.clone(),
                    push_pubkey: Some(URL_SAFE_NO_PAD.encode([9; 32])),
                    routing_id: Some("rt_abc-1".into()),
                    enabled: true,
                },
                |_| unreachable!(),
            )
            .unwrap();
        registry
            .execute(&mut db, Command::Touch { id, now: 200 }, |_| unreachable!())
            .unwrap();
    }

    #[test]
    fn approve_pending_and_register_consume_pending_atomically() {
        let (mut db, registry) = setup();
        let pending = registry
            .execute(
                &mut db,
                Command::SubmitPending {
                    pubkey: hex::encode([1; 32]),
                    device_name: "Phone".into(),
                    device_class: "mobile".into(),
                    remote: "10.0.0.1".into(),
                    now: 10,
                },
                |_| unreachable!(),
            )
            .unwrap();
        let pending_id = pending["id"].as_str().unwrap().to_owned();

        // Failure inserting into paired_devices rolls back the pending deletion.
        db.execute_batch("CREATE TRIGGER fail BEFORE INSERT ON paired_devices BEGIN SELECT RAISE(ABORT,'failed'); END;").unwrap();
        assert_eq!(
            registry.execute(
                &mut db,
                Command::ApprovePending {
                    id: pending_id.clone(),
                    user: "owner".into(),
                    now: 20,
                },
                |_| unreachable!(),
            ),
            Err("database_unavailable")
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM access_pending_pair_requests",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(lookup(&db, [1; 32]).unwrap(), Identity::Unknown);

        // Expired pending request cannot be approved.
        db.execute_batch("DROP TRIGGER fail").unwrap();
        assert_eq!(
            registry.execute(
                &mut db,
                Command::ApprovePending {
                    id: pending_id.clone(),
                    user: "owner".into(),
                    now: 10 + PAIR_REQUEST_TTL_MS,
                },
                |_| unreachable!(),
            ),
            Err("not_found")
        );

        // Unexpired pending request approves atomically with a single timestamp.
        let approved = registry
            .execute(
                &mut db,
                Command::ApprovePending {
                    id: pending_id.clone(),
                    user: "owner".into(),
                    now: 50,
                },
                |_| unreachable!(),
            )
            .unwrap();
        assert_eq!(approved["requestId"], pending_id);
        assert_eq!(approved["approvedAt"], 50);
        assert_eq!(approved["device"]["createdAt"], 50);
        assert_eq!(approved["device"]["lastSeen"], 50);
        assert_eq!(
            registry
                .execute(
                    &mut db,
                    Command::ListPending { now: 50 },
                    |_| unreachable!()
                )
                .unwrap(),
            json!([])
        );

        // Register with consume_pending_for_pubkey succeeds with consumedPending=false
        // when no pending request exists (no expiry race), and true when one exists.
        let no_pending = registry
            .execute(&mut db, registration("owner", true), |_| unreachable!())
            .unwrap();
        assert_eq!(no_pending["consumedPending"], false);

        registry
            .execute(
                &mut db,
                Command::SubmitPending {
                    pubkey: hex::encode([3; 32]),
                    device_name: "Laptop".into(),
                    device_class: "desktop".into(),
                    remote: "".into(),
                    now: 60,
                },
                |_| unreachable!(),
            )
            .unwrap();
        let with_pending = registry
            .execute(
                &mut db,
                Command::Register {
                    pubkey: hex::encode([3; 32]),
                    name: "Laptop".into(),
                    user: "owner".into(),
                    device_class: "desktop".into(),
                    now: 65,
                    consume_pending_for_pubkey: true,
                },
                |_| unreachable!(),
            )
            .unwrap();
        assert_eq!(with_pending["consumedPending"], true);
        assert_eq!(
            registry
                .execute(
                    &mut db,
                    Command::ListPending { now: 65 },
                    |_| unreachable!()
                )
                .unwrap(),
            json!([])
        );
    }

    #[test]
    fn schema_errors_distinguish_missing_feature_vs_newer_readonly_vs_corrupt() {
        let (mut db, registry) = setup_raw();
        // Missing feature rows before Prepare -> database_unavailable (not read_only).
        assert_eq!(
            registry.execute(&mut db, registration("owner", false), |_| unreachable!()),
            Err("database_unavailable")
        );
        // Newer layout without devices v1 -> newer_database.
        db.execute_batch("PRAGMA user_version=3").unwrap();
        assert_eq!(
            registry.execute(&mut db, Command::Prepare, |_| unreachable!()),
            Err("newer_database")
        );
        assert_eq!(
            registry.execute(&mut db, registration("owner", false), |_| unreachable!()),
            Err("database_read_only")
        );

        // Real v1 database migrates cleanly via Prepare.
        db.execute_batch("PRAGMA user_version=2").unwrap();
        db.execute_batch(DEVICES_MIGRATIONS[0]).unwrap();
        db.execute("INSERT INTO store_features VALUES('devices',1)", [])
            .unwrap();
        db.execute(
            "INSERT INTO paired_devices VALUES('d1',?,'Old','owner','mobile',1,1)",
            [hex::encode([5; 32])],
        )
        .unwrap();
        assert_eq!(
            registry
                .execute(&mut db, Command::Prepare, |_| unreachable!())
                .unwrap(),
            json!({"devicesReadOnly": false, "accessReadOnly": false})
        );
        let listed = registry
            .execute(&mut db, Command::List, |_| unreachable!())
            .unwrap();
        assert_eq!(listed[0]["id"], "d1");
        assert_eq!(listed[0]["push_enabled"], 0);

        // Feature version > expected -> read-only only for that feature.
        db.execute(
            "UPDATE store_features SET version=9 WHERE feature='access'",
            [],
        )
        .unwrap();
        assert_eq!(
            registry
                .execute(&mut db, Command::Prepare, |_| unreachable!())
                .unwrap(),
            json!({"devicesReadOnly": false, "accessReadOnly": true})
        );
        assert_eq!(
            registry.execute(&mut db, registration("owner", true), |_| unreachable!()),
            Err("database_read_only")
        );
        assert!(registry
            .execute(&mut db, registration("owner", false), |_| unreachable!())
            .is_ok());

        // Dropped store_features -> database_unavailable (not read_only).
        db.execute_batch("DROP TABLE store_features").unwrap();
        assert_eq!(
            registry.execute(&mut db, Command::Prepare, |_| unreachable!()),
            Err("database_unavailable")
        );
        assert_eq!(
            registry.execute(&mut db, registration("owner", false), |_| unreachable!()),
            Err("database_unavailable")
        );
    }

    #[test]
    fn validation_and_legacy_noncanonical_pubkey_normalization() {
        let (mut db, registry) = setup();
        let raw_key = [0xABu8; 32];
        let hex_lower = hex::encode(raw_key);
        let hex_upper = hex_lower.to_uppercase();
        let b64_std = STANDARD_PAD_INDIFFERENT.encode(raw_key);
        let b64_url = URL_SAFE_NO_PAD.encode(raw_key);

        // U+FEFF trimmed, U+0085 rejected, trailing base64 bits rejected.
        assert_eq!(
            key(&format!("\u{FEFF} {hex_upper} \u{FEFF}")),
            Some(raw_key)
        );
        assert_eq!(key(&format!("\u{FEFF}{b64_std}\u{FEFF}")), Some(raw_key));
        assert_eq!(key(&format!("  {b64_url}  ")), Some(raw_key));
        assert_eq!(key(&format!("\u{0085}{hex_lower}")), None);
        // Every non-zero trailing bit on the 43rd base64 char is rejected.
        let valid_last = "AEIMQUYcgkosw048";
        let prefix = "A".repeat(42);
        for ch in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".chars() {
            let candidate = format!("{prefix}{ch}");
            assert_eq!(
                key(&candidate).is_some(),
                valid_last.contains(ch),
                "43rd char {ch:?}"
            );
            let padded = format!("{prefix}{ch}=");
            assert_eq!(
                key(&padded).is_some(),
                valid_last.contains(ch),
                "padded 43rd char {ch:?}"
            );
        }

        // Legacy non-canonical pubkey row in paired_devices is updated in place
        // instead of creating a duplicate row.
        db.execute(
            "INSERT INTO paired_devices(id,pubkey,name,user,device_class,created_at,last_seen)
             VALUES('legacy1',?,'Old','alice','mobile',10,10)",
            [&b64_std],
        )
        .unwrap();
        let updated = registry
            .execute(
                &mut db,
                Command::Register {
                    pubkey: hex_upper.clone(),
                    name: "\u{202E}My\u{200B} Phone\u{0007} ".into(),
                    user: "owner".into(),
                    device_class: "mobile".into(),
                    now: 25,
                    consume_pending_for_pubkey: false,
                },
                |_| unreachable!(),
            )
            .unwrap();
        assert_eq!(updated["device"]["id"], "legacy1");
        assert_eq!(updated["device"]["user"], "alice");
        assert_eq!(updated["device"]["pubkey"], hex_lower);
        assert_eq!(updated["device"]["name"], "My Phone");
        assert_eq!(
            db.query_row("SELECT count(*) FROM paired_devices", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT pubkey FROM paired_devices WHERE id='legacy1'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            hex_lower
        );
        assert_eq!(
            lookup(&db, raw_key).unwrap(),
            Identity::Paired {
                id: "legacy1".into(),
                mobile: true
            }
        );

        // Name / user / class / remote validation.
        assert_eq!(
            sanitize_device_name(&"a".repeat(80))
                .unwrap()
                .chars()
                .count(),
            64
        );
        assert_eq!(sanitize_device_name("\u{202E}\u{200B}\u{FEFF}  "), None);
        assert_eq!(sanitize_remote("\u{202E}1.2.3.4:5\u{0000}"), "1.2.3.4:5");
        assert_eq!(validate_user(" owner "), Some("owner"));
        assert_eq!(validate_user("*"), None);
        assert_eq!(validate_user("a b"), None);
        assert_eq!(validate_user("a\x1fb"), None);
        assert_eq!(validate_user("a\x7fb"), None);
        assert_eq!(validate_user(&"x".repeat(129)), None);
        assert_eq!(
            validate_user(&"x".repeat(128)),
            Some("x".repeat(128).as_str())
        );

        // SetPush validation.
        let desk = registry
            .execute(
                &mut db,
                Command::Register {
                    pubkey: hex::encode([7; 32]),
                    name: "Desk".into(),
                    user: "owner".into(),
                    device_class: "desktop".into(),
                    now: 30,
                    consume_pending_for_pubkey: false,
                },
                |_| unreachable!(),
            )
            .unwrap();
        let desk_id = desk["device"]["id"].as_str().unwrap().to_owned();
        assert_eq!(
            registry.execute(
                &mut db,
                Command::SetPush {
                    id: "missing".into(),
                    push_pubkey: None,
                    routing_id: None,
                    enabled: false,
                },
                |_| unreachable!(),
            ),
            Err("not_found")
        );
        assert_eq!(
            registry.execute(
                &mut db,
                Command::SetPush {
                    id: desk_id,
                    push_pubkey: Some(b64_url.clone()),
                    routing_id: None,
                    enabled: false,
                },
                |_| unreachable!(),
            ),
            Err("push_unavailable")
        );
        // Invalid push key, invalid routing id, routing id without push key, enabled without route.
        for bad in [
            Command::SetPush {
                id: "legacy1".into(),
                push_pubkey: Some("not-a-key".into()),
                routing_id: None,
                enabled: false,
            },
            Command::SetPush {
                id: "legacy1".into(),
                push_pubkey: Some(b64_url.clone()),
                routing_id: Some("bad/route".into()),
                enabled: true,
            },
            Command::SetPush {
                id: "legacy1".into(),
                push_pubkey: None,
                routing_id: Some("rt_ok".into()),
                enabled: false,
            },
            Command::SetPush {
                id: "legacy1".into(),
                push_pubkey: Some(b64_url.clone()),
                routing_id: None,
                enabled: true,
            },
        ] {
            assert_eq!(
                registry.execute(&mut db, bad, |_| unreachable!()),
                Err("invalid")
            );
        }
        // Hex push key is normalized to unpadded base64url.
        registry
            .execute(
                &mut db,
                Command::SetPush {
                    id: "legacy1".into(),
                    push_pubkey: Some(hex_lower),
                    routing_id: Some("rt_ok-1".into()),
                    enabled: true,
                },
                |_| unreachable!(),
            )
            .unwrap();
        let stored_push: String = db
            .query_row(
                "SELECT push_pubkey FROM paired_devices WHERE id='legacy1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored_push, b64_url);
    }
}
