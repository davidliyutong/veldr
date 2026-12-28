//! Electron gives Rust the already-authorized stream and the actual browser
//! endpoint. Only the HTTP head and completion return to the shell.
use crate::{error::hublink_error, hublink::NativeHublinkStream};
use bytes::Bytes;
use napi::{
    bindgen_prelude::{ArrayBuffer, Either3, JsObjectValue, JsValue, Object, Promise, Uint8Array},
    threadsafe_function::ThreadsafeFunction,
    Error, Result, Status,
};
use napi_derive::napi;
use net_hublink::{
    BridgeControl, CancelCode, MuxStream, MuxStreamHandle, StreamEvent, StreamKind,
    StreamSendOptions, AUX_CHUNK, AUX_JSON, BRIDGE_BULK_WINDOW, BRIDGE_WINDOW, MAX_FRAME_PAYLOAD,
    MAX_MESSAGE_BYTES,
};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::{oneshot, Mutex, Semaphore};
use tokio_util::sync::CancellationToken;

const AUX_TEXT: u32 = 1;
const AUX_BYTES: u32 = 2;
type Writer = ThreadsafeFunction<Uint8Array, Promise<()>, Uint8Array, Status, false>;
type Post = ThreadsafeFunction<RendererPacket, (), RendererPacket, Status, false>;

fn failure(message: &str) -> Error {
    Error::from_reason(message.to_owned())
}

#[napi(object)]
pub struct RendererPacket {
    pub t: String,
    pub b: Uint8Array,
}

fn renderer_frame(event: Object<'_>) -> Result<(u32, Bytes)> {
    let frame = event.get_named_property::<Either3<String, Uint8Array, Object<'_>>>("data")?;
    let (aux, data) = match frame {
        Either3::A(text) => (AUX_TEXT, Bytes::from(text)),
        Either3::B(buf) => (AUX_BYTES, Bytes::copy_from_slice(&buf)),
        Either3::C(value) if value.is_arraybuffer()? => {
            // Validated on this exact value, before any other JS invocation.
            let buf = unsafe { value.to_unknown().cast::<ArrayBuffer<'_>>()? };
            (AUX_BYTES, Bytes::copy_from_slice(&buf))
        }
        Either3::C(control) => {
            let message = match control.get_named_property::<String>("t")?.as_str() {
                "ack" => json!({"t":"ack","n":control.get_named_property::<u32>("n")?}),
                "close" => {
                    json!({"t":"close","code":control.get_named_property::<u32>("code")?,"reason":control.get_named_property::<String>("reason")?})
                }
                _ => return Err(failure("invalid renderer control")),
            };
            (AUX_JSON, Bytes::from(message.to_string()))
        }
    };
    if data.len() > MAX_MESSAGE_BYTES {
        return Err(failure("message too large"));
    }
    Ok((aux, data))
}

#[napi]
impl NativeHublinkStream {
    /// Registered directly as MessagePortMain's input listener.
    #[napi]
    pub fn renderer_event(&self, event: Object<'_>) {
        let ctl = self.endpoint_control();
        if let Ok((aux, data)) = renderer_frame(event) {
            if ctl.try_send(data, StreamSendOptions { aux, fin: false }) {
                return;
            }
        }
        ctl.cancel(CancelCode::Cancelled, "renderer_input_failed");
    }

    #[napi]
    pub async fn renderer_channel(&self, post: Post) -> Result<Option<String>> {
        let mut stream = self.client_endpoint().await?;
        if stream.kind() != StreamKind::Channel {
            return Err(failure("not a channel"));
        }
        while let Some(event) = stream.recv().await {
            let m = match event {
                StreamEvent::Message(m) => m,
                StreamEvent::Cancelled { reason, .. } => return Ok(Some(reason)),
                StreamEvent::End => break,
            };
            if !matches!(m.aux, AUX_JSON | AUX_TEXT | AUX_BYTES) {
                return Err(failure("invalid channel frame"));
            }
            // The same bounded wire record decoded in portSocket. Await the
            // MessagePort delivery before granting another frame to the mux.
            let mut packet = Vec::with_capacity(5 + m.data.len());
            packet.push(m.aux as u8);
            packet.extend_from_slice(&(m.data.len() as u32).to_le_bytes());
            packet.extend_from_slice(&m.data);
            post.call_async_catch(RendererPacket {
                t: "raw".into(),
                b: packet.into(),
            })
            .await?;
        }
        stream.end();
        Ok(None)
    }

    #[napi]
    pub async fn browser_request(&self, write: Writer) -> Result<NativeBrowserRequest> {
        let stream = self.client_endpoint().await?;
        let control = stream.control_handle();
        let window = if stream.kind() == StreamKind::Upload {
            BRIDGE_BULK_WINDOW
        } else {
            BRIDGE_WINDOW
        };
        let credit = Arc::new(Semaphore::new(BRIDGE_WINDOW));
        let (head, headers) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        let stop = CancellationToken::new();
        let result = NativeBrowserRequest {
            control: control.clone(),
            headers: Mutex::new(headers),
            finished: Mutex::new(finished),
            credit: credit.clone(),
            stop: stop.clone(),
        };
        tokio::spawn(async move {
            let received = tokio::select! {
                biased;
                _=stop.cancelled()=>Err(failure("aborted")),
                response=receive(stream,write,head,&credit,window)=>response,
            };
            credit.close();
            if received.is_err() {
                control.cancel(CancelCode::Cancelled, "response_interrupted");
            } else {
                control.end();
            }
            let _ = done.send(received);
        });
        Ok(result)
    }
}

async fn send(control: &MuxStreamHandle, aux: u32, data: Bytes) -> Result<()> {
    control
        .send(data, StreamSendOptions { aux, fin: false })
        .await
        .map_err(hublink_error)
}
async fn replenish(control: &MuxStreamHandle, n: usize) -> Result<()> {
    send(control, AUX_JSON, BridgeControl::Credit { n }.encode()).await
}

async fn receive(
    mut stream: MuxStream,
    write: Writer,
    head: oneshot::Sender<String>,
    credit: &Semaphore,
    window: usize,
) -> Result<()> {
    let mut head = Some(head);
    let control = stream.control_handle();
    let mut consumed = 0;
    let capacity = if stream.kind() == StreamKind::Download {
        BRIDGE_BULK_WINDOW
    } else {
        BRIDGE_WINDOW
    };
    while let Some(StreamEvent::Message(m)) = stream.recv().await {
        if m.aux == AUX_CHUNK && head.is_none() && m.data.len() <= MAX_FRAME_PAYLOAD {
            write
                .call_async_catch(Uint8Array::new(m.data.to_vec()))
                .await?
                .await?;
            consumed += 1;
            if consumed >= capacity / 4 {
                replenish(&control, consumed).await?;
                consumed = 0;
            }
            continue;
        }
        if m.aux != AUX_JSON {
            return Err(failure("invalid response payload"));
        }
        let msg: Value =
            serde_json::from_slice(&m.data).map_err(|_| failure("invalid bridge frame"))?;
        match msg["t"].as_str() {
            Some("head") => {
                let h = head.take().ok_or_else(|| failure("duplicate response"))?;
                let status = msg["head"]["status"]
                    .as_u64()
                    .ok_or_else(|| failure("missing status"))?;
                h.send(msg["head"].to_string())
                    .map_err(|_| failure("abandoned response"))?;
                if matches!(status, 101 | 103 | 204 | 205 | 304) {
                    return Ok(());
                }
                if capacity > BRIDGE_WINDOW {
                    replenish(&control, capacity - BRIDGE_WINDOW).await?;
                }
            }
            Some("credit") => {
                let n = msg["n"].as_u64().ok_or_else(|| failure("missing credit"))?;
                if n == 0 || n > window.saturating_sub(credit.available_permits()) as u64 {
                    return Err(failure("invalid credit"));
                }
                credit.add_permits(n as usize);
            }
            Some("end") if head.is_none() => return Ok(()),
            Some("error") => {
                return Err(failure(
                    msg["message"].as_str().unwrap_or("response failed"),
                ))
            }
            _ => return Err(failure("invalid bridge control")),
        }
    }
    Err(failure("missing final response frame"))
}

#[napi]
pub struct NativeBrowserRequest {
    control: MuxStreamHandle,
    credit: Arc<Semaphore>,
    stop: CancellationToken,
    headers: Mutex<oneshot::Receiver<String>>,
    finished: Mutex<oneshot::Receiver<Result<()>>>,
}
impl Drop for NativeBrowserRequest {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}
#[napi]
impl NativeBrowserRequest {
    #[napi]
    pub async fn headers(&self) -> Result<String> {
        (&mut *self.headers.lock().await)
            .await
            .map_err(|_| failure("connection closed before headers"))
    }
    #[napi]
    pub async fn finished(&self) -> Result<()> {
        (&mut *self.finished.lock().await)
            .await
            .map_err(|_| failure("connection closed"))?
    }
    #[napi]
    pub async fn write(&self, bytes: Uint8Array) -> Result<()> {
        for data in bytes.chunks(MAX_FRAME_PAYLOAD) {
            self.credit
                .acquire()
                .await
                .map_err(|_| failure("request ended"))?
                .forget();
            send(&self.control, AUX_CHUNK, Bytes::copy_from_slice(data)).await?;
        }
        Ok(())
    }
    #[napi]
    pub async fn finish(&self) -> Result<()> {
        send(&self.control, AUX_JSON, BridgeControl::End.encode()).await
    }
    #[napi]
    pub fn cancel(&self) {
        self.stop.cancel();
    }
}
