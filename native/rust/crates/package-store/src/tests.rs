use super::*;
use std::fs;
use std::os::unix::fs::{symlink, DirBuilderExt, PermissionsExt};

#[test]
fn corrupted_upload_leaves_prior_release_intact_and_links_are_never_trusted() {
    let temp = Temp::new();
    let dir = &temp.0;
    let path = dir.join("machine.mjs");
    let artifact = || Artifact {
        id: "sample".into(),
        path: path.clone(),
        size: 4,
        integrity: hex::encode(Sha256::digest(b"good")),
        platform: None,
    };
    artifact().publish(b"good".to_vec()).unwrap();
    assert!(artifact().publish(b"evil".to_vec()).is_err());
    assert!(artifact().cached().unwrap());
    let other = dir.join("prior");
    fs::hard_link(&path, &other).unwrap();
    assert!(artifact().cached().is_err());
    fs::remove_file(&path).unwrap();
    symlink(&other, &path).unwrap();
    assert!(!artifact().cached().unwrap());
    artifact().publish(b"good".to_vec()).unwrap();
    assert!(!path.is_symlink());
    fs::set_permissions(dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(artifact().validate().is_err());
    assert_eq!(fs::read(other).unwrap(), b"good");
}

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("store-{:x}", getrandom::u64().unwrap()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        Self(dir)
    }

    fn store(&self) -> Arc<Store> {
        Store::new(
            &self.0,
            &["builtin".into()],
            "linux-arm64",
            &["linux-arm64".into()],
            "1.0.0",
        )
        .unwrap()
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn module() -> Value {
    json!({
        "id":"sample","version":"1.0.0","engines":{"host":"^1"},
        "actions":["read"],"digest":"c".repeat(64),"size":4,
        "integrity":hex::encode(Sha256::digest(b"code")),
        "native":{"linux-arm64":{"size":5,"integrity":hex::encode(Sha256::digest(b"addon"))}}
    })
}

async fn sync(
    session: &Session,
    owner: &str,
    entries: Vec<Value>,
    parts: &[&[u8]],
) -> io::Result<Vec<String>> {
    let body = serde_json::to_vec(&json!({"owner":owner,"entries":entries})).unwrap();
    let (mut sender, mut receiver) = tokio::io::duplex(16 << 10);
    sender.write_all(&body).await?;
    for part in parts {
        sender.write_u32(part.len() as u32).await?;
        sender.write_all(part).await?;
        sender.write_u32(0).await?;
    }
    sender.shutdown().await?;
    let mut withdrawn = Vec::new();
    session
        .sync(&mut receiver, body.len() as u64, |ids| {
            withdrawn = ids;
            std::future::ready(Ok(()))
        })
        .await?;
    let mut response = String::new();
    sender.read_to_string(&mut response).await?;
    assert_eq!(
        response.lines().count(),
        if parts.is_empty() { 1 } else { 2 }
    );
    Ok(withdrawn)
}

#[tokio::test]
async fn rejects_the_entire_catalog_before_writing_any_release() {
    let temp = Temp::new();
    let store = temp.store();
    let session = store.session();
    let owner = "a".repeat(64);
    for change in [
        json!({"id":"builtin"}),
        json!({"id":"../x"}),
        json!({"version":"../x"}),
        json!({"engines":{"host":"^99"}}),
        json!({"integrity":"incomplete"}),
        json!({"actions":["bad/path"]}),
        json!({"service":true,"api":"workbench"}),
        json!({"service":true,"actions":["service.activate"]}),
        json!({"native":{"../other":{"size":1,"integrity":owner}}}),
        json!({"size":0}),
        json!({"id":"sample"}),
    ] {
        let mut bad = module();
        bad["id"] = "second".into();
        bad.as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        assert!(sync(&session, &owner, vec![module(), bad], &[])
            .await
            .is_err());
        assert!(!store.root.exists());
    }
    symlink(&temp.0, &store.root).unwrap();
    assert!(sync(&session, &owner, vec![module()], &[]).await.is_err());
    assert!(!temp.0.join(&owner).exists());
}

#[tokio::test]
async fn services_are_private_to_their_selecting_session_and_not_action_workers() {
    let temp = Temp::new();
    let store = temp.store();
    let session = store.session();
    let owner = "a".repeat(64);
    let mut plugin = module();
    plugin["api"] = "workbench".into();
    plugin["service"] = true.into();
    plugin["actions"] = json!(["service.activate"]);
    sync(&session, &owner, vec![plugin.clone()], &[b"code", b"addon"])
        .await
        .unwrap();
    assert_eq!(session.services().await.programs[0]["module"], plugin);
    assert!(store.session().services().await.programs.is_empty());
    assert!(session
        .grant("sample", &"c".repeat(64), "service.activate")
        .await
        .is_err());
    assert_eq!(
        sync(&session, &owner, vec![], &[]).await.unwrap(),
        ["sample"]
    );
    assert!(session.services().await.programs.is_empty());
}

#[tokio::test]
async fn a_failed_or_incompatible_update_preserves_the_current_grant() {
    let temp = Temp::new();
    let store = temp.store();
    let session = store.session();
    let owner = "a".repeat(64);
    let hash = "c".repeat(64);
    let release = || vec![module()];
    assert!(sync(&session, &owner, release(), &[b"code", b"wrong"])
        .await
        .is_err());
    assert!(session.grant("sample", &hash, "read").await.is_err());
    sync(&session, &owner, release(), &[b"addon"])
        .await
        .unwrap();
    let mut next = module();
    next["digest"] = "d".repeat(64).into();
    assert!(sync(&session, &owner, vec![next], &[b"evil"])
        .await
        .is_err());
    let mut redefined = module();
    redefined["actions"] = json!(["write"]);
    assert!(sync(&session, &owner, vec![redefined], &[]).await.is_err());
    assert!(sync(&session, &"b".repeat(64), vec![], &[]).await.is_err());
    assert!(session.grant("sample", &hash, "write").await.is_err());
    assert!(session
        .grant("sample", &"d".repeat(64), "read")
        .await
        .is_err());
    assert!(session.grant("sample", &hash, "read").await.is_ok());
}

#[tokio::test]
async fn repairs_only_missing_artifacts_and_retains_active_owners_across_generations() {
    let temp = Temp::new();
    let store = temp.store();
    let session = store.session();
    let owner = "a".repeat(64);
    let release = || vec![module()];
    sync(&session, &owner, release(), &[b"code", b"addon"])
        .await
        .unwrap();
    let dir = store
        .root
        .join(&owner)
        .join("sample/1.0.0")
        .join("c".repeat(64));
    let path = dir.join("native").join(format!(
        "sample-{}.node",
        &module()["native"]["linux-arm64"]["integrity"]
            .as_str()
            .unwrap()[..16]
    ));
    let code = dir.join("machine.mjs");
    assert_eq!(code.metadata().unwrap().mode() & 0o777, 0o600);
    assert_eq!(path.metadata().unwrap().mode() & 0o777, 0o700);
    fs::remove_file(&path).unwrap();
    symlink(&code, &path).unwrap();
    assert_eq!(
        sync(&session, &owner, release(), &[b"addon"])
            .await
            .unwrap(),
        ["sample"]
    );
    assert!(!path.is_symlink());
    assert_eq!(fs::read(&code).unwrap(), b"code");
    let other = temp.store();
    let peer = other.session();
    sync(&peer, &owner, release(), &[]).await.unwrap();
    assert_eq!(
        sync(&session, &owner, vec![], &[]).await.unwrap(),
        ["sample"]
    );
    drop(session);
    let later = SystemTime::now() + std::time::Duration::from_secs(31 * 86400);
    store.reap(later).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"addon");
    drop(peer);
    store.reap(later).unwrap();
    assert!(!dir.exists());
}

#[tokio::test]
async fn inaccessible_obsolete_release_cannot_reject_a_committed_selection() {
    let temp = Temp::new();
    let store = temp.store();
    let session = store.session();
    let owner = "a".repeat(64);
    sync(&session, &owner, vec![module()], &[b"code", b"addon"])
        .await
        .unwrap();
    let dir = store
        .root
        .join(&owner)
        .join("sample/1.0.0")
        .join("c".repeat(64));
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        sync(&session, &owner, vec![], &[]).await.unwrap(),
        ["sample"]
    );
    assert!(session
        .grant("sample", &"c".repeat(64), "read")
        .await
        .is_err());
    assert!(dir.exists());
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    sync(&session, &owner, vec![], &[]).await.unwrap();
    assert!(!dir.exists());
}
