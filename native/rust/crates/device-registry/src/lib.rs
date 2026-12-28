// @state paired-devices | Hub device ID and public key | pairing, push changes and revocation | load the registry and push targets together | commit registration or revocation before publishing it | Hub device registry
// @state-input pairing-tables | Device records and push columns belong to the current database and schema
// @state-input hub-access | Consume a matching pending request in the same transaction as registration
//! The SQLite row is the sole authority for admission. Revocation and the
//! final session install share a gate across workspace generations.
#[cfg(feature = "service")]
pub mod rpc;
use base64::{
    engine::general_purpose::{STANDARD_PAD_INDIFFERENT, URL_SAFE_PAD_INDIFFERENT},
    Engine,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Arc, OnceLock},
};
use tokio::sync::RwLock;

pub const TABLE: &str = "paired_devices";
type Key = [u8; 32];
type Result<T> = std::result::Result<T, &'static str>;

fn key(s: &str) -> Option<Key> {
    let s = s.trim();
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
    List,
    Register {
        pubkey: String,
        name: String,
        user: String,
        device_class: String,
        now: i64,
        pending_id: Option<String>,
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
}

fn version(db: &Connection, feature: &str) -> Result<i64> {
    db.query_row(
        "SELECT version FROM store_features WHERE feature=?",
        [feature],
        |r| r.get(0),
    )
    .map_err(|_| "database_read_only")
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
    fn execute(
        &self,
        db: &mut Connection,
        cmd: Command,
        disconnect: impl FnOnce(&str),
    ) -> Result<Value> {
        if matches!(cmd, Command::List) {
            let extra = if version(db, "devices")? >= 2 {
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
                        "id": id, "pubkey": pubkey,
                        "name": r.get::<_,String>(2)?,
                        "user": r.get::<_,String>(3)?,
                        "device_class": r.get::<_,String>(4)?,
                        "created_at": r.get::<_,i64>(5)?,
                        "last_seen": r.get::<_,i64>(6)?,
                        "push_pubkey": r.get::<_,Option<String>>(7)?,
                        "routing_id": r.get::<_,Option<String>>(8)?,
                        "push_enabled": r.get::<_,i64>(9)?
                    }))
                })
                .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
                .map_err(|_| "database_unavailable")?;
            return Ok(Value::Array(rows));
        }
        let mut revoked = self.revoked.blocking_write();
        db.pragma_update(None, "synchronous", "FULL")
            .map_err(|_| "database_unavailable")?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| "database_unavailable")?;
        let layout: i64 = tx
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|_| "database_unavailable")?;
        if layout != 2 || version(&tx, "devices")? != 2 {
            return Err("database_read_only");
        }
        match cmd {
            Command::List => unreachable!(),
            Command::Register {
                pubkey,
                name,
                user,
                device_class,
                now,
                pending_id,
            } => {
                let k = key(&pubkey).ok_or("invalid")?;
                if hex::encode(k) != pubkey
                    || name.trim().is_empty()
                    || user.is_empty()
                    || !matches!(device_class.as_str(), "desktop" | "mobile")
                {
                    return Err("invalid");
                }
                if let Some(pending) = pending_id {
                    if version(&tx, "access")? != 2 {
                        return Err("database_read_only");
                    }
                    let n = tx
                        .execute(
                            "DELETE FROM access_pending_pair_requests WHERE id=? AND pubkey=? AND expires_at>?",
                            params![pending, pubkey,now],
                        )
                        .map_err(|_| "database_unavailable")?;
                    if n != 1 {
                        return Err("not_found");
                    }
                }
                let existing = tx
                    .query_row(
                        "SELECT id,user,created_at FROM paired_devices WHERE pubkey=?",
                        [&pubkey],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, i64>(2)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(|_| "database_unavailable")?;
                let (id, user, created) = if let Some(previous) = existing {
                    previous
                } else {
                    let count: i64 = tx
                        .query_row("SELECT count(*) FROM paired_devices", [], |r| r.get(0))
                        .map_err(|_| "database_unavailable")?;
                    if count >= 32 {
                        return Err("limit_exceeded");
                    }
                    let mut random = [0; 8];
                    getrandom::fill(&mut random).map_err(|_| "random_unavailable")?;
                    (hex::encode(random), user, now)
                };
                tx.execute("INSERT INTO paired_devices(id,pubkey,name,user,device_class,created_at,last_seen) VALUES(?,?,?,?,?,?,?)
                    ON CONFLICT(pubkey) DO UPDATE SET name=excluded.name,device_class=excluded.device_class,last_seen=excluded.last_seen",
                    params![id,pubkey,name,user,device_class,created,now]).map_err(|_|"database_unavailable")?;
                tx.commit().map_err(|_| "database_unavailable")?;
                revoked.retain(|x| x != &k);
                return Ok(
                    json!({"id":id,"pubkey":pubkey,"user":user,"name":name,"deviceClass":device_class,"createdAt":created,"lastSeen":now}),
                );
            }
            Command::Revoke { id } => {
                let key_text = tx
                    .query_row(
                        "DELETE FROM paired_devices WHERE id=? RETURNING pubkey",
                        [&id],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()
                    .map_err(|_| "database_unavailable")?;
                let Some(text) = key_text else {
                    return Ok(json!({"removed":false}));
                };
                tx.commit().map_err(|_| "database_unavailable")?;
                disconnect(&id);
                if let Some(k) = key(&text) {
                    revoked.push_back(k);
                    if revoked.len() > 256 {
                        revoked.pop_front();
                    }
                }
                return Ok(json!({"removed":true}));
            }
            Command::SetPush {
                id,
                push_pubkey,
                routing_id,
                enabled,
            } => {
                tx.execute("UPDATE paired_devices SET push_pubkey=?,routing_id=?,push_enabled=? WHERE id=?",params![push_pubkey,routing_id,enabled,id]).map_err(|_|"database_unavailable")?;
            }
            Command::Touch { id, now } => {
                tx.execute(
                    "UPDATE paired_devices SET last_seen=? WHERE id=?",
                    params![now, id],
                )
                .map_err(|_| "database_unavailable")?;
            }
        }
        tx.commit().map_err(|_| "database_unavailable")?;
        Ok(Value::Null)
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
    fn setup() -> (Connection, Arc<Registry>) {
        let uri = format!(
            "file:devices-{}?mode=memory&cache=shared",
            getrandom::u64().unwrap()
        );
        let db = Connection::open(&uri).unwrap();
        db.execute_batch("PRAGMA user_version=2;
         CREATE TABLE store_features(feature TEXT PRIMARY KEY,version INTEGER);
         INSERT INTO store_features VALUES ('devices',2),('access',2);
         CREATE TABLE paired_devices(id TEXT PRIMARY KEY,pubkey TEXT UNIQUE,name TEXT,user TEXT,device_class TEXT,created_at INTEGER,last_seen INTEGER,push_pubkey TEXT,routing_id TEXT,push_enabled INTEGER DEFAULT 0);
         CREATE TABLE access_pending_pair_requests(id TEXT PRIMARY KEY,pubkey TEXT,expires_at INTEGER);").unwrap();
        let registry = Arc::new(Registry::default());
        registry.bind(move || Connection::open(&uri).map_err(|_| "database_unavailable"));
        (db, registry)
    }
    fn registration(user: &str, pending_id: Option<String>) -> Command {
        Command::Register {
            pubkey: hex::encode([1; 32]),
            name: "phone".into(),
            user: user.into(),
            device_class: "mobile".into(),
            now: 7,
            pending_id,
        }
    }
    #[test]
    fn stale_handshake_cannot_bind_after_repairing_the_same_key() {
        let (mut db, registry) = setup();
        let original = registry
            .execute(&mut db, registration("owner", None), |_| unreachable!())
            .unwrap();
        let refresh = registry
            .execute(&mut db, registration("other", None), |_| unreachable!())
            .unwrap();
        assert_eq!(original, refresh);
        let id = original["id"].as_str().unwrap();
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
            .execute(&mut db, registration("new", None), |_| unreachable!())
            .unwrap();
        let new_id = paired["id"].as_str().unwrap();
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
            .execute(&mut db, registration("owner", None), |_| unreachable!())
            .unwrap();
        let id = paired["id"].as_str().unwrap();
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
            .execute(&mut db, registration("owner", None), |_| unreachable!())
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
    fn registration_rolls_back_pending_claim_and_rejects_newer_layouts() {
        let (mut db, registry) = setup();
        db.execute(
            "INSERT INTO access_pending_pair_requests VALUES('pending',?,100)",
            [hex::encode([1; 32])],
        )
        .unwrap();
        db.execute_batch("CREATE TRIGGER fail BEFORE INSERT ON paired_devices BEGIN SELECT RAISE(ABORT,'failed'); END;").unwrap();
        assert!(registry
            .execute(
                &mut db,
                registration("owner", Some("pending".into())),
                |_| unreachable!()
            )
            .is_err());
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM access_pending_pair_requests",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert!(matches!(lookup(&db, [1; 32]).unwrap(), Identity::Unknown));
        db.execute_batch("DROP TRIGGER fail; UPDATE access_pending_pair_requests SET expires_at=7")
            .unwrap();
        assert_eq!(
            registry.execute(
                &mut db,
                registration("owner", Some("pending".into())),
                |_| unreachable!()
            ),
            Err("not_found")
        );
        db.execute_batch("PRAGMA user_version=3").unwrap();
        assert_eq!(
            registry.execute(&mut db, registration("owner", None), |_| unreachable!()),
            Err("database_read_only")
        );
    }
}
