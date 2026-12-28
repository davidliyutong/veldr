// The only data from a client socket exposed to JS is a direct management
// call. Session attachment transfers the unconsumed prefix in Rust.
use crate::{error::coded_error, wire::NativeLink};
use napi::{
    bindgen_prelude::{Buffer, Uint8Array},
    Result,
};
use napi_derive::napi;
use net_hublink::socket::{self, Binding, Incoming};
use std::sync::Mutex;
use tokio::sync::{mpsc, Mutex as AsyncMutex};

#[napi]
pub struct NativeSocketListener {
    binding: Mutex<Option<Binding>>,
    requests: AsyncMutex<mpsc::Receiver<Incoming>>,
}

#[napi]
pub async fn listen_hub_socket(path: String, limit: u32) -> Result<NativeSocketListener> {
    let (binding, requests) = socket::listen(path.as_ref(), limit as usize)
        .map_err(|e| coded_error("listen_failed", e))?;
    Ok(NativeSocketListener {
        binding: Mutex::new(Some(binding)),
        requests: AsyncMutex::new(requests),
    })
}

#[napi]
impl NativeSocketListener {
    #[napi]
    pub fn close(&self) {
        self.binding.lock().unwrap().take();
    }

    #[napi]
    pub async fn accept(&self) -> Option<NativeSocketRequest> {
        let req = self.requests.lock().await.recv().await?;
        if self.binding.lock().unwrap().is_none() {
            return None;
        }
        Some(NativeSocketRequest(Mutex::new(Some(req))))
    }
}

#[napi]
pub struct NativeSocketRequest(Mutex<Option<Incoming>>);

#[napi]
impl NativeSocketRequest {
    #[napi(getter)]
    pub fn owner_message(&self) -> Option<Buffer> {
        match self.0.lock().unwrap().as_ref()? {
            Incoming::Management { message, .. } => Some(Buffer::from(message.to_vec())),
            _ => None,
        }
    }
    #[napi(getter)]
    pub fn relayed(&self) -> bool {
        matches!(
            self.0.lock().unwrap().as_ref(),
            Some(Incoming::Session { relayed: true, .. })
        )
    }
    #[napi]
    pub async fn respond(&self, bytes: Uint8Array) -> Result<()> {
        let Some(Incoming::Management { reply, .. }) = self.0.lock().unwrap().take() else {
            return Err(coded_error("invalid_operation", "not a management request"));
        };
        reply
            .send(bytes.as_ref())
            .await
            .map_err(|e| coded_error("write_failed", e))
    }
    #[napi]
    pub fn close(&self) {
        self.0.lock().unwrap().take();
    }
    #[napi]
    pub fn attach(&self) -> Result<NativeLink> {
        let Some(Incoming::Session { socket, .. }) = self.0.lock().unwrap().take() else {
            return Err(coded_error("invalid_operation", "not a session"));
        };
        napi::bindgen_prelude::within_runtime_if_available(|| {
            let (wire, monitor) = socket.attach().map_err(|e| coded_error("protocol", e))?;
            Ok(NativeLink::stream(wire, monitor, None))
        })
    }
}
