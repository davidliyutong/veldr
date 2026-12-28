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
    FreezeDevice {
        device: String,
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
fn query(db: &Connection, op: Op, data: Vec<u8>) -> Result<Reply> {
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

fn open(path: &std::path::Path, ms: u32) -> Result<Connection> {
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
    // A feature's statements cannot select another file or load code.
    db.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
        AuthAction::Attach { .. } | AuthAction::Detach { .. } => Authorization::Deny,
        AuthAction::Function { function_name }
            if function_name.eq_ignore_ascii_case("load_extension") =>
        {
            Authorization::Deny
        }
        _ => Authorization::Allow,
    }))
    .map_err(sql_error)?;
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
    connections: HashMap<Key, mpsc::SyncSender<Task>>,
    tasks: JoinSet<Key>,
}
impl Storage {
    pub fn handle(
        &mut self,
        request: Request,
        call: Call,
        bytes: Vec<u8>,
        files: &Files,
        network: &crate::network::Network,
    ) {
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
                let path = match database {
                    Database::Hub => files.hub.clone(),
                    Database::Installations => files.installations.clone(),
                };
                let (tx, rx) = mpsc::sync_channel::<Task>(1);
                self.connections.insert(key, tx);
                self.tasks.spawn_blocking(move || {
                    let db = match open(&path, timeout) {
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
                                job.request.answer(query(&db, job.operation, job.data))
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
            Command::FreezeDevice { device } => {
                network.freeze_device(&device, 1_000);
                request.answer(Ok(Value::Null.into()));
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
