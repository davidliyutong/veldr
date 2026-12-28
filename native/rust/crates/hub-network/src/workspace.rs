//! Long-lived transports consult the active workspace when dispatching a
//! new operation. An in-flight operation always keeps its original peer.
use super::Result;
use host_rpc::{Peer, Reply};
use serde_json::Value;
use std::sync::{Arc, RwLock};

#[derive(Clone, Default)]
pub(super) struct Workspace(Arc<RwLock<Option<Peer>>>);

impl Workspace {
    pub fn bind(&self, peer: Peer) {
        *self.0.write().unwrap() = Some(peer);
    }

    pub fn retire(&self) {
        if let Some(peer) = self.0.write().unwrap().take() {
            peer.close();
        }
    }

    pub fn is_current(&self, peer: &Peer) -> bool {
        self.current().is_ok_and(|current| current.same_peer(peer))
    }

    pub fn current(&self) -> Result<Peer> {
        self.0
            .read()
            .unwrap()
            .clone()
            .ok_or("workspace_unavailable".into())
    }

    pub async fn call(&self, method: &str, input: Value, bytes: &[u8]) -> Result<Reply> {
        self.current()?.call(method, input, bytes).await
    }

    pub fn notify(&self, event: Value) -> Result<()> {
        if let Ok(peer) = self.current() {
            peer.notify(event)?;
        }
        Ok(())
    }
}
