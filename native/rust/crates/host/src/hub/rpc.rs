use super::Call;
use host_rpc::Peer;
use serde_json::{json, Value};
use std::{
    os::{fd::OwnedFd, unix::net::UnixStream},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::time::timeout;

// Use the shipped framing and decoder on both sides. No listener or fixture
// method is registered in the product. The nested call exceeds the window:
// waiting for its reply while dispatching must leave both readers running.
#[tokio::test]
async fn typescript_service_contract() {
    exercise("native-rpc", async |peer, mut messages| {
        while let Some(message) = messages.recv().await {
            let mut request = message.request.unwrap();
            match request.method.as_str() {
                "wait" => {
                    peer.notify(json!("started")).unwrap();
                    request.cancelled().await;
                }
                "finish" => {
                    peer.close();
                    drop(request);
                    return true;
                }
                _ => match Call::decode(&request.method, message.value) {
                    Ok(Call::Ready) => {
                        let payload = vec![255; (1 << 20) + 11];
                        let response = peer
                            .call("network", json!({"op":"message","session":1}), &payload)
                            .await
                            .unwrap();
                        assert_eq!(response.bytes, payload);
                    }
                    Ok(_) => (),
                    Err(e) => {
                        request.answer(Err(e));
                        continue;
                    }
                },
            }
            request.answer(Ok(Value::Null.into()));
        }
        false
    })
    .await;
}

pub(crate) async fn exercise(script: &str, run: impl AsyncFnOnce(Peer, host_rpc::Inbox) -> bool) {
    let (here, there) = UnixStream::pair().unwrap();
    let mut child = Command::new("bun")
        .arg(format!(
            "../../../../backend/hosts/bun/testdata/{script}.ts"
        ))
        .stdin(Stdio::from(OwnedFd::from(there.try_clone().unwrap())))
        .stdout(Stdio::from(OwnedFd::from(there)))
        .spawn()
        .unwrap();
    here.set_nonblocking(true).unwrap();
    let (peer, messages) = Peer::connect(tokio::net::UnixStream::from_std(here).unwrap());
    let result = timeout(Duration::from_secs(30), run(peer.clone(), messages)).await;
    peer.close();
    let exited = timeout(Duration::from_secs(5), async {
        while child.try_wait().unwrap().is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await
        }
    })
    .await;
    if exited.is_err() {
        let _ = child.kill();
    }
    assert!(child.wait().unwrap().success());
    assert!(result.unwrap());
}
