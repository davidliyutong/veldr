//! Connections to the shared hub and installation databases live here. A synchronous
//! transaction has a dedicated connection and never blocks the transport
//! reactor. Retiring the workspace drains its accepted operations and rolls
//! back uncommitted work before another workspace can claim the namespace.
use host_rpc::{Error, Reply, Request};
use rusqlite::{
    hooks::{AuthAction, AuthContext, Authorization},
    params_from_iter,
    types::{Value as Cell, ValueRef},
    Connection, OpenFlags,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, sync::mpsc, time::Duration};
use tokio::task::JoinSet;

type Result<T> = std::result::Result<T, Error>;
type Key = (u32, u32);

fn has_prefix_and_underscore(name: &str, prefix: &str) -> bool {
    name.len() > prefix.len()
        && name.is_char_boundary(prefix.len())
        && name[..prefix.len()].eq_ignore_ascii_case(prefix)
        && name.as_bytes()[prefix.len()] == b'_'
}

/// Tables whose writes belong to a dedicated transaction owner. The
/// generic storage worker need not know the schema or owner protocol.
#[derive(Clone, Copy, Default)]
pub(super) struct Reserved(pub &'static [&'static str]);
impl Reserved {
    fn contains(self, name: &str) -> bool {
        self.0
            .iter()
            .any(|reserved| reserved.eq_ignore_ascii_case(name))
    }
    fn owns_index(self, index_name: &str) -> bool {
        const AUTOINDEX: &str = "sqlite_autoindex_";
        self.0.iter().any(|reserved| {
            index_name.eq_ignore_ascii_case(reserved)
                || has_prefix_and_underscore(index_name, reserved)
                || (index_name.len() > AUTOINDEX.len()
                    && index_name.is_char_boundary(AUTOINDEX.len())
                    && index_name[..AUTOINDEX.len()].eq_ignore_ascii_case(AUTOINDEX)
                    && has_prefix_and_underscore(&index_name[AUTOINDEX.len()..], reserved))
        })
    }
    fn authorize(self, db: &Connection) -> Result<()> {
        db.authorizer(Some(move |ctx: AuthContext<'_>| match ctx.action {
            AuthAction::Attach { .. } | AuthAction::Detach { .. } => Authorization::Deny,
            AuthAction::Function { function_name }
                if function_name.eq_ignore_ascii_case("load_extension") =>
            {
                Authorization::Deny
            }
            AuthAction::Reindex { index_name } if self.owns_index(index_name) => {
                Authorization::Deny
            }
            AuthAction::Insert { table_name }
            | AuthAction::Update { table_name, .. }
            | AuthAction::Delete { table_name }
            | AuthAction::CreateTable { table_name }
            | AuthAction::AlterTable { table_name, .. }
            | AuthAction::DropTable { table_name }
            | AuthAction::CreateIndex { table_name, .. }
            | AuthAction::DropIndex { table_name, .. }
            | AuthAction::CreateTrigger { table_name, .. }
            | AuthAction::DropTrigger { table_name, .. }
            | AuthAction::CreateTempTrigger { table_name, .. }
            | AuthAction::DropTempTrigger { table_name, .. }
            | AuthAction::CreateVtable { table_name, .. }
            | AuthAction::DropVtable { table_name, .. }
                if self.contains(table_name) =>
            {
                Authorization::Deny
            }
            _ => Authorization::Allow,
        }))
        .map_err(sql_error)
    }
}

#[derive(PartialEq)]
pub(super) struct Files {
    pub hub: PathBuf,
    pub installations: PathBuf,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Database {
    Hub,
    Installations,
}
enum Task {
    Query(Job),
    Close(Request),
}
struct Job {
    request: Request,
    operation: Op,
    data: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Call {
    client: u32,
    command: Command,
}
#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    Open {
        database: Database,
        connection: u32,
        timeout: u32,
    },
    Use {
        connection: u32,
        operation: Op,
    },
    Close {
        connection: u32,
    },
    Leave,
}
#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
enum Op {
    State,
    ReadBlob {
        blob: Blob,
        offset: u32,
        length: u32,
    },
    WriteBlob {
        blob: Blob,
        offset: u32,
    },
    Exec {
        sql: String,
    },
    Run {
        sql: String,
        params: Vec<Param>,
    },
    Get {
        sql: String,
        params: Vec<Param>,
    },
    All {
        sql: String,
        params: Vec<Param>,
    },
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Blob {
    table: String,
    column: String,
    id: String,
}

impl Blob {
    fn open(self, db: &Connection, read: bool) -> Result<rusqlite::blob::Blob<'_>> {
        if db.is_autocommit() {
            return Err("missing_transaction".into());
        }
        let id = self.id.parse().map_err(|_| Error::from("bad_params"))?;
        db.blob_open("main", self.table.as_str(), self.column.as_str(), id, read)
            .map_err(sql_error)
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Param {
    Int(i64),
    Float(f64),
    Text(String),
    Null,
    Big { integer: String },
    Blob { offset: usize, length: usize },
}

impl Param {
    fn decode(self, data: &[u8]) -> Result<Cell> {
        Ok(match self {
            Self::Int(n) => Cell::Integer(n),
            Self::Float(n) => Cell::Real(n),
            Self::Text(s) => Cell::Text(s),
            Self::Null => Cell::Null,
            Self::Big { integer } => Cell::Integer(integer.parse().map_err(|_| "invalid_integer")?),
            Self::Blob { offset, length } => Cell::Blob(
                data.get(offset..offset.checked_add(length).ok_or("invalid_blob")?)
                    .ok_or("invalid_blob")?
                    .into(),
            ),
        })
    }
}
fn sql_error(e: rusqlite::Error) -> Error {
    Error {
        code: "sqlite".into(),
        detail: json!({"message":e.to_string(),"errcode":e.sqlite_error().map(|error|error.extended_code)}),
    }
}
const MAX_SAFE: i64 = (1 << 53) - 1;
fn integer(n: i64) -> Value {
    if (-MAX_SAFE..=MAX_SAFE).contains(&n) {
        json!(n)
    } else {
        json!({"integer":n.to_string()})
    }
}
fn query(db: &Connection, op: Op, data: Vec<u8>, reserved: Reserved) -> Result<Reply> {
    let run = matches!(op, Op::Run { .. });
    let first = matches!(op, Op::Get { .. });
    let (sql, params) = match op {
        Op::State => return Ok(json!({"transaction": u8::from(!db.is_autocommit())}).into()),
        Op::ReadBlob {
            blob,
            offset,
            length,
        } => {
            if length > 1 << 20 {
                return Err("rpc_overflow".into());
            }
            let mut bytes = vec![0; length as usize];
            blob.open(db, true)?
                .read_at_exact(&mut bytes, offset as usize)
                .map_err(sql_error)?;
            return Ok(Reply {
                value: Value::Null,
                bytes,
            });
        }
        Op::WriteBlob { blob, offset } => {
            if reserved.contains(&blob.table) {
                return Err("reserved_table".into());
            }
            if data.len() > 1 << 20 {
                return Err("rpc_overflow".into());
            }
            let mut dest = blob.open(db, false)?;
            dest.write_at(&data, offset as usize).map_err(sql_error)?;
            dest.close().map_err(sql_error)?;
            return Ok(Value::Null.into());
        }
        Op::Exec { sql } => {
            db.execute_batch(&sql).map_err(sql_error)?;
            return Ok(Value::Null.into());
        }
        Op::Run { sql, params } | Op::Get { sql, params } | Op::All { sql, params } => {
            (sql, params)
        }
    };
    let mut statement = db.prepare_cached(&sql).map_err(sql_error)?;
    let bindings = params
        .into_iter()
        .map(|v| v.decode(&data))
        .collect::<Result<Vec<_>>>()?;
    let args = params_from_iter(bindings);
    if run {
        let changes = statement.execute(args).map_err(sql_error)?;
        return Ok(
            json!({"changes":changes,"lastInsertRowid":integer(db.last_insert_rowid())}).into(),
        );
    }
    let columns = statement
        .column_names()
        .iter()
        .map(|s| s.to_string())
        .collect::<Vec<_>>();
    let mut rows = statement.query(args).map_err(sql_error)?;
    let mut bytes = vec![];
    let mut records = vec![];
    let mut size = 0;
    while let Some(row) = rows.next().map_err(sql_error)? {
        let mut record = serde_json::Map::new();
        for (index, name) in columns.iter().enumerate() {
            let value = match row.get_ref(index).map_err(sql_error)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(i) => integer(i),
                ValueRef::Real(f) => json!(f),
                ValueRef::Text(s) => Value::String(String::from_utf8_lossy(s).into_owned()),
                ValueRef::Blob(b) => {
                    let offset = bytes.len();
                    bytes.extend_from_slice(b);
                    json!({"offset":offset,"length":b.len()})
                }
            };
            size += name.len() + value.as_str().map_or(8, str::len) + 4;
            if size + bytes.len() > 8 << 20 {
                return Err("rpc_overflow".into());
            }
            record.insert(name.clone(), value);
        }
        records.push(Value::Object(record));
        if first {
            break;
        }
    }
    Ok(Reply {
        value: if first {
            records.pop().unwrap_or(Value::Null)
        } else {
            Value::Array(records)
        },
        bytes,
    })
}

pub(super) fn open(path: &std::path::Path, ms: u32, reserved: Reserved) -> Result<Connection> {
    let meta = path
        .symlink_metadata()
        .map_err(|_| "database_unavailable")?;
    if !meta.is_file() {
        return Err("unsafe_database".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 || meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() }
        {
            return Err("unsafe_database".into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err("unsafe_database".into());
        }
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(sql_error)?;
    db.busy_timeout(Duration::from_millis(ms.min(30_000).into()))
        .map_err(sql_error)?;
    db.set_prepared_statement_cache_capacity(256);
    reserved.authorize(&db)?;
    Ok(db)
}

fn enqueue(tx: &mpsc::SyncSender<Task>, task: Task) {
    if let Err(e) = tx.try_send(task) {
        let (task, code) = match e {
            mpsc::TrySendError::Full(task) => (task, "store_busy"),
            mpsc::TrySendError::Disconnected(task) => (task, "store_closed"),
        };
        let request = match task {
            Task::Query(job) => job.request,
            Task::Close(request) => request,
        };
        request.answer(Err(code.into()));
    }
}

#[derive(Default)]
pub(super) struct Storage {
    reserved: Reserved,
    connections: HashMap<Key, mpsc::SyncSender<Task>>,
    tasks: JoinSet<Key>,
}
impl Storage {
    pub fn new(reserved: Reserved) -> Self {
        Self {
            reserved,
            ..Self::default()
        }
    }
    pub fn handle(&mut self, request: Request, call: Call, bytes: Vec<u8>, files: &Files) {
        let Call { client, command } = call;
        while let Some(finished) = self.tasks.try_join_next() {
            if let Ok(key) = finished {
                self.connections.remove(&key);
            }
        }
        match command {
            Command::Open {
                database,
                connection,
                timeout,
            } => {
                let key = (client, connection);
                if self.connections.contains_key(&key) || self.tasks.len() >= 64 {
                    request.answer(Err("store_busy".into()));
                    return;
                }
                let reserved = if matches!(database, Database::Hub) {
                    self.reserved
                } else {
                    Reserved::default()
                };
                let path = match database {
                    Database::Hub => files.hub.clone(),
                    Database::Installations => files.installations.clone(),
                };
                let (tx, rx) = mpsc::sync_channel::<Task>(1);
                self.connections.insert(key, tx);
                self.tasks.spawn_blocking(move || {
                    let db = match open(&path, timeout, reserved) {
                        Ok(db) => db,
                        Err(error) => {
                            request.answer(Err(error));
                            return key;
                        }
                    };
                    request.answer(Ok(Value::Null.into()));
                    while let Ok(task) = rx.recv() {
                        match task {
                            Task::Query(job) => {
                                job.request
                                    .answer(query(&db, job.operation, job.data, reserved))
                            }
                            Task::Close(request) => {
                                drop(db);
                                request.answer(Ok(Value::Null.into()));
                                break;
                            }
                        }
                    }
                    key
                });
            }
            Command::Use {
                connection,
                operation,
            } => {
                let Some(tx) = self.connections.get(&(client, connection)) else {
                    request.answer(Err("store_closed".into()));
                    return;
                };
                enqueue(
                    tx,
                    Task::Query(Job {
                        request,
                        operation,
                        data: bytes,
                    }),
                );
            }
            Command::Close { connection } => {
                if let Some(tx) = self.connections.get(&(client, connection)) {
                    enqueue(tx, Task::Close(request));
                } else {
                    request.answer(Err("store_closed".into()));
                }
            }
            Command::Leave => {
                self.connections.retain(|(id, _), _| *id != client);
                request.answer(Ok(Value::Null.into()));
            }
        }
    }
    pub async fn drain(&mut self) -> crate::Result<()> {
        self.connections.clear();
        while let Some(result) = self.tasks.join_next().await {
            result?;
        }
        Ok(())
    }
}

#[test]
fn sql_and_blob_updates_respect_the_transaction_owner() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE owned(id TEXT PRIMARY KEY, v BLOB);
         CREATE INDEX owned_idx ON owned(v);
         CREATE TRIGGER owned_trg AFTER INSERT ON owned BEGIN SELECT 1; END;
         CREATE TABLE plain(v BLOB);
         INSERT INTO plain VALUES (x'01');",
    )
    .unwrap();
    let reserved = Reserved(&["owned", "owned_second"]);
    reserved.authorize(&db).unwrap();
    for sql in [
        "INSERT INTO OWNED VALUES('1', x'01')",
        "UPDATE owned SET v=NULL",
        "DELETE FROM owned",
        "DROP TABLE owned",
        "CREATE TABLE owned_second(v BLOB)",
        "ALTER TABLE owned ADD COLUMN extra INT",
        "ALTER TABLE owned RENAME TO renamed_owned",
        "CREATE INDEX owned_idx2 ON owned(v)",
        "DROP INDEX owned_idx",
        "CREATE TRIGGER owned_trg2 BEFORE DELETE ON owned BEGIN SELECT 1; END",
        "CREATE TEMP TRIGGER owned_ttrg BEFORE DELETE ON owned BEGIN SELECT 1; END",
        "DROP TRIGGER owned_trg",
        "REINDEX owned",
        "REINDEX owned_idx",
        "REINDEX sqlite_autoindex_owned_1",
        "REINDEX",
    ] {
        assert!(db.execute_batch(sql).is_err(), "expected deny for: {sql}");
    }
    // Reads on reserved tables and writes/DDL on unreserved tables remain allowed.
    assert_eq!(
        db.query_row("SELECT count(*) FROM owned", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
    db.execute_batch("CREATE INDEX plain_idx ON plain(v); REINDEX plain; DROP INDEX plain_idx;")
        .unwrap();
    db.execute_batch("BEGIN").unwrap();
    let write = |table: &str| {
        query(
            &db,
            Op::WriteBlob {
                blob: Blob {
                    table: table.into(),
                    column: "v".into(),
                    id: "1".into(),
                },
                offset: 0,
            },
            vec![2],
            reserved,
        )
    };
    assert_eq!(write("Owned").unwrap_err().code, "reserved_table");
    assert_eq!(write("OWNED_SECOND").unwrap_err().code, "reserved_table");
    write("plain").unwrap();
    db.execute_batch("COMMIT").unwrap();
}
