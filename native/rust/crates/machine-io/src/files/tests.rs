use super::pending::{Commit, Note, Owner};
use super::*;
use std::os::unix::fs::{symlink, PermissionsExt};
use tokio::io::{duplex, AsyncBufReadExt, BufReader, DuplexStream};

struct Machine {
    files: Files,
    home: PathBuf,
}

struct Client(
    BufReader<DuplexStream>,
    tokio::task::JoinHandle<io::Result<()>>,
);

impl Drop for Machine {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.home);
    }
}

impl Machine {
    fn new() -> Self {
        let home = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("machine-io-{:x}", getrandom::u64().unwrap()));
        fs::create_dir(&home).unwrap();
        let base = home.join(".data");
        let host = base.join("host");
        fs::create_dir_all(&host).unwrap();
        Self {
            files: Files::new(&home, &base, &host, "tests"),
            home,
        }
    }
    fn connect(&self, request: Value) -> Client {
        let (client, mut server) = duplex(8192);
        let service = self.files.clone();
        let task = tokio::spawn(async move {
            service
                .serve(
                    &serde_json::to_vec(&request).unwrap(),
                    &mut server,
                    &AtomicU64::new(0),
                    &AtomicU64::new(0),
                )
                .await
        });
        Client(BufReader::new(client), task)
    }
    async fn put(&self, request: Value, body: &[u8]) -> Value {
        let mut client = self.connect(request);
        let ready = client.reply().await;
        if ready["ok"] != true {
            return ready;
        }
        client.send(body).await;
        client.finish().await
    }
    fn note(&self, id: &str) -> (PathBuf, Note) {
        let path = self.files.pending.record(Some(id)).unwrap();
        let note = self.files.pending.load(&path, Some(id)).unwrap().unwrap();
        (path, note)
    }
}
impl Client {
    async fn reply(&mut self) -> Value {
        let mut text = String::new();
        self.0.read_line(&mut text).await.unwrap();
        serde_json::from_str(&text).unwrap()
    }
    async fn send(&mut self, body: &[u8]) {
        self.0.write_u32(body.len() as u32).await.unwrap();
        self.0.write_all(body).await.unwrap();
    }
    async fn finish(mut self) -> Value {
        self.0.write_u32(0).await.unwrap();
        let reply = self.reply().await;
        self.1.await.unwrap().unwrap();
        reply
    }
}

#[tokio::test]
async fn protect_data_through_aliases_and_recheck_names_before_publishing() {
    let node = Machine::new();
    let secret = node.files.base.join("config");
    fs::write(&secret, b"saved").unwrap();
    symlink(&secret, node.home.join("link")).unwrap();
    symlink(&node.files.base, node.home.join("dir")).unwrap();
    for path in ["~", "~/..", ".data/config", "link", "dir/config"] {
        let reply = node
            .connect(json!({"op":"fs.write","guarded":true,"path":path}))
            .reply()
            .await;
        assert_eq!(reply["code"], "refused", "{reply}");
    }
    let shared = node.home.join("shared");
    let path = shared.join("config");
    fs::create_dir(&shared).unwrap();
    let request = json!({"op":"fs.write","guarded":true,"path":path});
    for parent in [false, true] {
        let mut client = node.connect(request.clone());
        assert_eq!(client.reply().await["ok"], true);
        client.send(b"unsafe").await;
        if parent {
            fs::rename(&shared, node.home.join("old")).unwrap();
            symlink(&node.files.base, &shared).unwrap();
        } else {
            symlink(&secret, &path).unwrap();
        }
        assert_eq!(client.finish().await["code"], "conflict");
        if !parent {
            fs::remove_file(&path).unwrap();
        }
    }
    assert_eq!(fs::read(secret).unwrap(), b"saved");
}

#[tokio::test]
async fn exclusive_names_and_lost_receipts_use_the_published_inode() {
    let node = Machine::new();
    let path = node.home.join(".env");
    symlink("nothing", &path).unwrap();
    let upload = |id| json!({"op":"fs.write","path":"~/.env","unique":true,"upload_mode":"overwrite","upload_id":id});
    let mut first = node.connect(upload("upload-1"));
    let mut second = node.connect(upload("upload-2"));
    for client in [&mut first, &mut second] {
        assert_eq!(client.reply().await["ok"], true);
    }
    let (_, n) = node.note("upload-1");
    let staged = n.path.symlink_metadata().unwrap();
    assert_eq!(staged.mode() & 0o777, 0o600);
    first.send(b"first").await;
    second.send(b"second").await;
    let target = node.home.join(".env-1");
    assert_eq!(first.finish().await["stat"]["path"], json!(target));
    assert_eq!(
        second.finish().await["stat"]["path"],
        json!(node.home.join(".env-2"))
    );
    assert_eq!(staged.ino(), target.metadata().unwrap().ino());
    assert!(path.is_symlink());
    assert_eq!(fs::read(&target).unwrap(), b"first");
    let (record, mut note) = node.note("upload-1");
    // Simulate death between rename and the durable completion reply.
    note.lease_mut().unwrap().commit = Some(Commit {
        path: target.clone(),
        size: 5,
        published: false,
    });
    note.write(&record).unwrap();
    let query =
        || node.files.pending.control("upload-1", false).unwrap()["upload"]["commit"].clone();
    assert_eq!(query(), json!({"state":"committed","path":target}));
    fs::rename(&target, node.home.join("moved")).unwrap();
    fs::write(&target, b"other").unwrap();
    assert_eq!(query(), json!({"state":"unknown"}));
    assert_eq!(
        node.files.pending.control("upload-1", true).unwrap()["removed"],
        false
    );
    assert_eq!(
        node.connect(upload("upload-1")).reply().await["code"],
        "upload_committed"
    );
    assert_eq!(
        node.put(
            json!({"op":"fs.write","path":target,"upload_mode":"skip"}),
            b"x"
        )
        .await["ok"],
        true
    );
    assert_eq!(
        node.put(
            json!({"op":"fs.write","path":target,"upload_mode":"fail"}),
            b"x"
        )
        .await["code"],
        "exists"
    );
    assert_eq!(fs::read(target).unwrap(), b"other");
}

#[tokio::test]
async fn replacing_preserves_permissions_hard_links_and_the_editors_lock() {
    let node = Machine::new();
    let path = node.home.join("file");
    let alias = node.home.join("alias");
    fs::write(&path, b"original").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
    let old = File::open(&path).unwrap();
    let request = json!({"op":"fs.write","path":path,"guarded":true,"mtime_ms":1700000000000_i64});
    let result = node.put(request.clone(), b"single").await;
    assert_eq!(result["stat"]["mtime"], 1700000000000_i64);
    assert_ne!(
        path.metadata().unwrap().ino(),
        old.metadata().unwrap().ino()
    );
    assert_eq!(path.metadata().unwrap().mode() & 0o777, 0o640);
    fs::hard_link(&path, &alias).unwrap();
    let editor = File::open(&alias).unwrap();
    editor.try_lock().unwrap();
    assert_eq!(
        node.put(request.clone(), b"conflicting").await["code"],
        "busy"
    );
    assert_eq!(fs::read(&path).unwrap(), b"single");
    drop(editor);
    assert_eq!(node.put(request, b"updated").await["ok"], true);
    assert_eq!(fs::read(&alias).unwrap(), b"updated");
}

#[tokio::test]
async fn no_end_marker_cannot_publish_even_when_every_byte_arrived() {
    let node = Machine::new();
    let mut partial = node.connect(json!({"op":"fs.write","path":"target","total_bytes":3}));
    assert_eq!(partial.reply().await["ok"], true);
    partial.send(b"abc").await;
    partial.0.shutdown().await.unwrap();
    assert_eq!(partial.reply().await["code"], "interrupted");
    partial.1.await.unwrap().unwrap();
    assert_eq!(fs::read_dir(&node.home).unwrap().count(), 1);
    let header = json!({"op":"fs.write","path":"target","upload_id":"upload-1","total_bytes":8,"source_fingerprint":"1"});
    assert_eq!(node.put(header.clone(), b"abc").await["code"], "incomplete");
    let (_, note) = node.note("upload-1");
    let mut request = header;
    request["offset"] = 3.into();
    let guard = File::open(&note.path).unwrap();
    guard.try_lock().unwrap();
    assert_eq!(node.connect(request.clone()).reply().await["code"], "busy");
    drop(guard);
    request["source_fingerprint"] = Value::Null;
    assert_eq!(
        node.connect(request.clone()).reply().await["code"],
        "upload_mismatch"
    );
    request["source_fingerprint"] = "1".into();
    fs::rename(&note.path, node.home.join("moved")).unwrap();
    fs::write(&note.path, b"new").unwrap();
    assert_eq!(
        node.connect(request).reply().await["code"],
        "upload_mismatch"
    );
    assert_eq!(fs::read(note.path).unwrap(), b"new");
}

#[tokio::test]
async fn retention_counts_only_idle_leases_and_checks_the_file_before_removal() {
    let node = Machine::new();
    let request = |id| json!({"op":"fs.write","path":id,"total_bytes":4,"upload_id":id});
    let mut active = node.connect(request("upload-1"));
    assert_eq!(active.reply().await["ok"], true);
    active.send(b"full").await;
    for id in ["upload-2", "upload-3", "upload-4"] {
        assert_eq!(node.put(request(id), b"???").await["code"], "incomplete");
    }
    let (old_record, mut old) = node.note("upload-2");
    old.lease_mut().unwrap().expires = pending::now() + 100_000;
    old.write(&old_record).unwrap();
    let (expired_record, mut expired) = node.note("upload-3");
    expired.lease_mut().unwrap().expires = 1;
    expired.write(&expired_record).unwrap();
    fs::rename(&expired.path, node.home.join("displaced")).unwrap();
    fs::write(&expired.path, b"replacement").unwrap();
    node.files.pending.sweep_to(3).unwrap();
    assert!(!old_record.exists() && !old.path.exists());
    assert!(!expired_record.exists());
    assert_eq!(fs::read(&expired.path).unwrap(), b"replacement");
    assert_eq!(
        node.files.pending.control("upload-4", false).unwrap()["upload"]["offset"],
        3
    );
    assert_eq!(active.finish().await["ok"], true);
    assert_eq!(fs::read(node.home.join("upload-1")).unwrap(), b"full");

    // The cancellation interlock is held across the destructive part of
    // publication even if the destination requires an in-place rewrite.
    let claim = node.files.pending.claim("upload-4", true).unwrap();
    claim.committing().unwrap();
    assert_eq!(
        node.files.pending.control("upload-4", true).unwrap()["removed"],
        false
    );
    drop(claim);
    assert_eq!(
        node.files.pending.control("upload-4", true).unwrap()["removed"],
        true
    );
}

#[tokio::test]
async fn transient_files_require_a_dead_owner_and_matching_identity() {
    let node = Machine::new();
    let pending = &node.files.pending;
    let record = pending.record(None).unwrap();
    let path = node
        .home
        .join(format!("{}0000000000000000", pending.prefix));
    fs::write(&path, b"unpublished").unwrap();
    let pid = std::process::id() as i32;
    let mut note = Note {
        path: path.clone(),
        file_id: pending::identity(&path.metadata().unwrap()),
        private: false,
        owner: Owner::Process { pid, start: None },
    };
    note.write(&record).unwrap();
    pending.sweep().unwrap();
    assert!(record.exists() && path.exists());
    let malformed = pending.record(Some("unknown-1")).unwrap();
    note.owner = Owner::Process {
        pid,
        start: Some("not-the-writer".into()),
    };
    note.write(&malformed).unwrap();
    pending.sweep().unwrap();
    assert!(path.exists());
    note.write(&record).unwrap();
    pending.sweep().unwrap();
    assert!(!record.exists() && !path.exists());
    note.private = true;
    fs::write(&path, b"private").unwrap();
    note.file_id = pending::identity(&path.metadata().unwrap());
    note.write(&record).unwrap();
    pending.sweep().unwrap();
    assert!(path.exists());
    File::open(&path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1000))
        .unwrap();
    note.file_id = pending::identity(&path.metadata().unwrap());
    note.write(&record).unwrap();
    pending.sweep().unwrap();
    assert!(!path.exists());
}

#[tokio::test]
async fn regular_files_only_and_bounded_listings_with_links_and_an_overflow_body() {
    let node = Machine::new();
    let path = node.home.join("entries");
    fs::create_dir_all(path.join("folder")).unwrap();
    fs::write(path.join("f"), b"abc").unwrap();
    symlink("f", path.join("link")).unwrap();
    symlink("nothing", path.join("dangling")).unwrap();
    symlink(&path, node.home.join("alias")).unwrap();
    let request = json!({"op":"fs.list","path":"~/alias"});
    let list = node.connect(request.clone()).reply().await;
    assert_eq!(list["entries"][0]["name"], "folder");
    assert_eq!(list["entries"][1]["is_link"], true);
    assert_eq!(list["entries"][3]["size"], 3);
    for i in 0..160 {
        fs::write(path.join(format!("{}-{i:03}", "x".repeat(160))), b"").unwrap();
    }
    let mut reader = node.connect(request);
    let header = reader.reply().await;
    assert!(header["entries_length"].as_u64().unwrap() > 32 << 10);
    let mut body = Vec::new();
    reader.0.read_to_end(&mut body).await.unwrap();
    assert_eq!(header["entries_length"], body.len());
    assert_eq!(
        serde_json::from_slice::<Vec<Value>>(&body).unwrap().len(),
        164
    );
    let fifo = node.home.join("fifo");
    let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
    for op in ["fs.read", "fs.write"] {
        assert_eq!(
            node.connect(json!({"op":op,"path":fifo})).reply().await["code"],
            "bad_params"
        );
    }
    assert_eq!(
        node.connect(json!({"op":"fs.stat","path":"missing"}))
            .reply()
            .await["code"],
        "not_found"
    );
}
