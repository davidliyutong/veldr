//! Transfer the authorized stream once. Control and body are ordered on
//! their original lanes. No path is reopened, including for resumed ranges.
use super::super::streams::Direction;
use super::{closed, Id, Network, Reply, Result};
use net_hublink::{
    BridgeControl, StreamEvent, StreamKind, StreamSendOptions, AUX_CHUNK, AUX_JSON,
    BRIDGE_BULK_WINDOW, BRIDGE_WINDOW, DEFAULT_INITIAL_STREAM_WINDOW, MAX_FRAME_PAYLOAD,
};
use serde_json::json;
use std::time::{Duration, Instant};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::Semaphore,
};

impl Network {
    pub(super) async fn upload(
        &self,
        session: Id,
        key: Id,
        channel: Id,
        limit: u64,
        declared: Option<u64>,
        leased: bool,
    ) -> Result<Reply> {
        let dst = self.take_channel(channel)?;
        let mut body = self
            .body(
                session,
                key,
                if leased {
                    Direction::LeasedUpload
                } else {
                    Direction::Upload
                },
            )
            .await?;
        let stream = body.stream.as_mut().unwrap();
        if declared.is_some_and(|n| n > limit) {
            return Err("too_large".into());
        }
        let mut output = dst.output.into_inner();
        let mut receipt = dst.input.into_inner();
        // Keep reverse credit off the shared pipe until a batch is ready.
        // Separate channels can release a slot as soon as the write finishes.
        let batch =
            if stream.kind() == StreamKind::Upload && self.session(session)?.is_single_pipe() {
                BRIDGE_BULK_WINDOW / 4
            } else {
                1
            };
        let credit = BridgeControl::Credit { n: batch }.encode();
        let mut received = 0u64;
        let transfer = async {
            let mut chunks = 0;
            loop {
                let Some(StreamEvent::Message(m)) = stream.recv().await else {
                    return Err("incomplete".into());
                };
                match m.aux {
                    AUX_JSON => match BridgeControl::decode(&m.data, m.aux) {
                        Some(BridgeControl::End) => break,
                        Some(BridgeControl::Abort) => return Err("aborted".into()),
                        _ => return Err("invalid_control".into()),
                    },
                    AUX_CHUNK => {
                        let n = m.data.len();
                        if n == 0 || n > MAX_FRAME_PAYLOAD {
                            return Err("invalid_chunk".into());
                        }
                        if n as u64 > limit.saturating_sub(received) {
                            return Err("too_large".into());
                        }
                        received += n as u64;
                        self.state.lock().unwrap().traffic.uploads += n as u64;
                        if declared.is_some_and(|size| received > size) {
                            return Err("invalid_length".into());
                        }
                        output.write_u32(n as u32).await.map_err(closed)?;
                        output.write_all(&m.data).await.map_err(closed)?;
                        chunks += 1;
                        if chunks == batch {
                            chunks = 0;
                            stream
                                .send(
                                    credit.clone(),
                                    StreamSendOptions {
                                        aux: AUX_JSON,
                                        fin: false,
                                    },
                                )
                                .await
                                .map_err(closed)?;
                        }
                    }
                    _ => return Err("invalid_chunk".into()),
                }
            }
            if declared.is_some_and(|size| received != size) {
                return Err("incomplete".into());
            }
            output.write_u32(0).await.map_err(closed)?;
            Ok::<_, host_rpc::Error>(())
        };
        let result = net_machine::line(&mut receipt);
        tokio::pin!(result);
        let bytes = tokio::select! {
            biased;
            reply=&mut result=>reply,
            done=transfer=>{done?;result.await},
        }
        .map_err(closed)?;
        let _ = output.shutdown().await;
        Ok(Reply {
            value: json!(received),
            bytes,
        })
    }

    pub(super) async fn download(
        &self,
        session: Id,
        key: Id,
        channel: Id,
        length: Option<u64>,
    ) -> Result<Reply> {
        let owner = self.peer.current()?;
        let src = self.take_channel(channel)?;
        let mut body = self.body(session, key, Direction::Download).await?;
        let stream = body.stream.as_mut().unwrap();
        let mut input = src.input.into_inner();
        let control_handle = stream.control_handle();
        let credit = Semaphore::new(BRIDGE_WINDOW);
        let window = if stream.kind() == StreamKind::Download {
            BRIDGE_BULK_WINDOW
        } else {
            BRIDGE_WINDOW
        };
        // Bridge credit counts chunks. On a shared pipe keep a full grant
        // within one initial stream window so a slow reader cannot leave
        // several MiB ahead of interactive traffic in the same socket.
        let chunk = if self.session(session)?.is_single_pipe() {
            MAX_FRAME_PAYLOAD.min(DEFAULT_INITIAL_STREAM_WINDOW / window)
        } else {
            MAX_FRAME_PAYLOAD
        };
        let listen = async {
            loop {
                let Some(StreamEvent::Message(m)) = stream.recv().await else {
                    return Err("aborted".into());
                };
                let Some(BridgeControl::Credit { n }) = BridgeControl::decode(&m.data, m.aux)
                else {
                    return Err("aborted".into());
                };
                if n == 0 || n > window.saturating_sub(credit.available_permits()) {
                    return Err("invalid_credit".into());
                }
                credit.add_permits(n);
            }
        };
        let pump = async {
            let mut remaining = length.unwrap_or(0);
            let mut sent = 0u64;
            let mut last = Instant::now();
            loop {
                if remaining == 0 {
                    if length.is_some() {
                        break;
                    }
                    remaining = input.read_u32().await.map_err(closed)? as u64;
                    if remaining == 0 {
                        break;
                    }
                    if remaining > 1 << 20 {
                        return Err("invalid_chunk".into());
                    }
                }
                credit.acquire().await.map_err(closed)?.forget();
                let n = remaining.min(chunk as u64) as usize;
                let mut buf = vec![0; n];
                input.read_exact(&mut buf).await.map_err(closed)?;
                control_handle
                    .send(
                        buf.into(),
                        StreamSendOptions {
                            aux: AUX_CHUNK,
                            fin: false,
                        },
                    )
                    .await
                    .map_err(closed)?;
                remaining -= n as u64;
                sent += n as u64;
                self.state.lock().unwrap().traffic.downloads += n as u64;
                if last.elapsed() >= Duration::from_millis(100) {
                    let _ = owner.notify(
                        json!({"op":"progress","channel":channel,"sent":sent,"done":false}),
                    );
                    last = Instant::now();
                }
            }
            let _ =
                owner.notify(json!({"op":"progress","channel":channel,"sent":sent,"done":false}));
            control_handle
                .send(
                    BridgeControl::End.encode(),
                    StreamSendOptions {
                        aux: AUX_JSON,
                        fin: true,
                    },
                )
                .await
                .map_err(closed)?;
            Ok(json!(sent).into())
        };
        let result = tokio::select! {biased;result=listen=>result,result=pump=>result};
        if result.is_ok() {
            body.completed = true;
        }
        result
    }
}
