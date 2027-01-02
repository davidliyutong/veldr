use super::Call;
use host_rpc::exercise;
use serde_json::{json, Value};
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
