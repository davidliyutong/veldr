//! One bounded binary WebSocket lane. Its receiver is transferred exactly
//! once to Noise/L1. A message carries its receive credit until consumed.
use crate::{Limits, Result};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use net_hublink::transport::InputBudget;
use net_hublink::{
    L0Event, L0Sender, L0Transport, LaneClass, SendOutcome, TransportKind, DEFAULT_PENDING_BYTES,
    MAX_PENDING_MESSAGES,
};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{mpsc, watch, OwnedSemaphorePermit},
    time::timeout,
};
use tokio_tungstenite::{
    tungstenite::{
        protocol::{frame::coding::CloseCode, CloseFrame},
        Message,
    },
    WebSocketStream,
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Queue {
    bytes: usize,
    count: usize,
    paused: bool,
    closed: bool,
}

struct Wire {
    limits: Limits,
    state: Mutex<Queue>,
    writer: mpsc::UnboundedSender<Option<Bytes>>,
    events: mpsc::UnboundedSender<L0Event>,
    end: watch::Sender<Option<String>>,
}

impl L0Sender for Wire {
    fn kind(&self) -> &TransportKind {
        &TransportKind::Wss
    }
    fn max_message(&self) -> usize {
        self.limits.max_message
    }
    fn is_single_pipe(&self) -> bool {
        true
    }
    fn try_send(&self, _: LaneClass, msg: Bytes) -> SendOutcome {
        if msg.len() > self.max_message() {
            self.close("message_too_large");
            return SendOutcome::Closed;
        }
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return SendOutcome::Closed;
        }
        if state.paused {
            return SendOutcome::WouldBlock;
        }
        state.bytes += msg.len();
        state.count += 1;
        if self.writer.send(Some(msg)).is_err() {
            return SendOutcome::Closed;
        }
        if state.bytes >= self.limits.high || state.count >= MAX_PENDING_MESSAGES {
            state.paused = true;
            return SendOutcome::Backpressured;
        }
        SendOutcome::Sent
    }
    fn close(&self, reason: &str) {
        let mut state = self.state.lock().unwrap();
        if !state.closed {
            state.closed = true;
            // The close follows the last accepted control frame.
            let _ = self.writer.send(None);
            self.end.send_replace(Some(reason.to_string()));
            let _ = self.events.send(L0Event::Closed {
                reason: reason.to_string(),
            });
        }
    }
}

impl Wire {
    fn sent(&self, size: usize) {
        let mut state = self.state.lock().unwrap();
        state.bytes -= size;
        state.count -= 1;
        if state.paused
            && !state.closed
            && state.bytes <= self.limits.low
            && state.count < MAX_PENDING_MESSAGES
        {
            state.paused = false;
            let _ = self.events.send(L0Event::Drain {
                lane: LaneClass::Control,
            });
        }
    }
}

pub struct Connected {
    pub transport: L0Transport,
    pub end: watch::Receiver<Option<String>>,
    pub remote: std::net::SocketAddr,
}

pub(crate) fn attach<S>(
    socket: WebSocketStream<S>,
    limits: Limits,
    remote: std::net::SocketAddr,
    stop: CancellationToken,
    permit: Option<OwnedSemaphorePermit>,
) -> Connected
where
    S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
{
    let (events, rx) = mpsc::unbounded_channel();
    let (writer, mut messages) = mpsc::unbounded_channel();
    let (closed, end) = watch::channel(None);
    let sender = Arc::new(Wire {
        limits,
        state: Mutex::default(),
        writer,
        events,
        end: closed,
    });
    let transport = L0Transport {
        sender: sender.clone(),
        events: rx,
    };
    tokio::spawn(async move {
        let _permit = permit;
        let (mut sink, mut source) = socket.split();
        let input = async {
            let budget = InputBudget::default();
            while let Some(Ok(message)) = source.next().await {
                match message {
                    Message::Binary(bytes) => {
                        let Ok(event) = budget.receive(bytes).await else {
                            return "receive_overflow";
                        };
                        if sender.events.send(event).is_err() {
                            return "receiver_closed";
                        }
                    }
                    Message::Text(_) => return "binary_only",
                    Message::Close(_) => break,
                    // Tungstenite automatically replies to a ping.
                    _ => {}
                }
            }
            "eof"
        };
        let output = async {
            while let Some(Some(bytes)) = messages.recv().await {
                let len = bytes.len();
                if !matches!(
                    timeout(Duration::from_secs(30), sink.send(Message::Binary(bytes))).await,
                    Ok(Ok(()))
                ) {
                    return "write_failed";
                }
                sender.sent(len);
            }
            "closed"
        };
        let reason = tokio::select! {
            _=stop.cancelled()=>"server_shutdown",
            _=sender.events.closed()=>"receiver_closed",
            reason=input=>reason,
            reason=output=>reason,
        };
        sender.close(reason);
        let frame = (reason == "binary_only").then_some(CloseFrame {
            code: CloseCode::Unsupported,
            reason: "binary frames only".into(),
        });
        let _ = timeout(Duration::from_secs(1), sink.send(Message::Close(frame))).await;
    });
    Connected {
        transport,
        end,
        remote,
    }
}

pub(crate) fn check(limits: &Limits) -> Result<()> {
    if limits.max_message < net_hublink::MIN_MAX_MESSAGE
        || limits.max_message > DEFAULT_PENDING_BYTES
        || limits.low >= limits.high
        || limits.high > DEFAULT_PENDING_BYTES
        || limits.timeout.is_zero()
    {
        return Err("invalid_config".into());
    }
    Ok(())
}
