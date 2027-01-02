//! Wire peer of packages/services/src/rpc.ts. The reader never waits for a
//! handler or for outgoing credit. A cancellation leaves its call in the
//! table until the peer has released its resources and sends a result.
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot, watch, Notify, OwnedSemaphorePermit, Semaphore},
};

const LIMIT: usize = 8 << 20;
const MAX_CALLS: usize = 256;
const WINDOW: usize = 1 << 20;
const BATCH: usize = 64 << 10;
const HEADER: usize = 8;
const MAX_ID: u64 = (1 << 53) - 1;

#[derive(Debug)]
pub struct Reply {
    pub value: Value,
    pub bytes: Vec<u8>,
}
impl From<Value> for Reply {
    fn from(value: Value) -> Self {
        Self {
            value,
            bytes: Vec::new(),
        }
    }
}

#[derive(Debug)]
pub struct Error {
    pub code: String,
    pub detail: Value,
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.code)
    }
}
impl std::error::Error for Error {}
impl From<&str> for Error {
    fn from(code: &str) -> Self {
        Self {
            code: code.into(),
            detail: Value::Null,
        }
    }
}
type Result<T> = std::result::Result<T, Error>;

pub type Inbox = mpsc::Receiver<Incoming>;
pub struct Incoming {
    pub value: Value,
    pub bytes: Vec<u8>,
    pub request: Option<Request>,
    _quota: OwnedSemaphorePermit,
}
pub struct Request {
    peer: Peer,
    id: u64,
    pub method: String,
    cancelled: watch::Receiver<bool>,
}
impl Request {
    pub async fn cancelled(&mut self) {
        let _ = self.cancelled.wait_for(|stop| *stop).await;
    }
    /// A handed-off stream has its own owner. Loss of the issuer is
    /// distinct from an explicit cancel on this operation.
    pub async fn cancelled_explicitly(&mut self) {
        if self.cancelled.wait_for(|stop| *stop).await.is_err() {
            std::future::pending::<()>().await;
        }
    }
    pub fn answer(self, result: Result<Reply>) {
        let mut state = self.peer.0.state.lock().unwrap();
        if state.running.remove(&self.id).is_none() {
            return;
        }
        let error = match result {
            Ok(r) => state.push(json!([2, self.id, r.value]), &r.bytes).err(),
            Err(e) => Some(e),
        };
        if let Some(e) = error {
            if state
                .push(json!([3, self.id, e.code, e.detail]), &[])
                .is_err()
            {
                state.close();
            }
        }
        self.peer.0.changed.notify_one();
    }
}
impl Drop for Request {
    fn drop(&mut self) {
        let mut state = self.peer.0.state.lock().unwrap();
        if state.running.remove(&self.id).is_some() {
            if state.push(json!([3, self.id, "rpc_failed"]), &[]).is_err() {
                state.close();
            }
            self.peer.0.changed.notify_one();
        }
    }
}

#[derive(Default)]
struct State {
    waiting: HashMap<u64, oneshot::Sender<Result<Reply>>>,
    running: HashMap<u64, watch::Sender<bool>>,
    queue: VecDeque<Vec<u8>>,
    queued: usize,
    sent: usize,
    ack: usize,
    seq: u64,
    closed: bool,
}

impl State {
    fn close(&mut self) {
        self.closed = true;
        self.waiting.clear();
        self.running.clear();
        self.queue.clear();
    }
    fn push(&mut self, envelope: Value, bytes: &[u8]) -> Result<()> {
        if self.closed {
            return Err("rpc_closed".into());
        }
        let json = serde_json::to_vec(&envelope).map_err(|_| Error::from("invalid_rpc_frame"))?;
        let n = json.len() + bytes.len();
        if n > LIMIT || self.queued + n + HEADER > 2 * LIMIT {
            return Err("rpc_overflow".into());
        }
        let mut data = Vec::with_capacity(HEADER + n);
        data.extend_from_slice(&(n as u32).to_be_bytes());
        data.extend_from_slice(&(json.len() as u32).to_be_bytes());
        data.extend_from_slice(&json);
        data.extend_from_slice(bytes);
        self.queued += data.len();
        self.queue.push_back(data);
        Ok(())
    }
    fn batch(&mut self) -> Vec<u8> {
        let mut data = Vec::new();
        if self.ack > 0 {
            data.extend_from_slice(&[0; 4]);
            data.extend_from_slice(&(self.ack as u32).to_be_bytes());
            self.ack = 0;
        }
        while self.sent < WINDOW {
            let Some(next) = self.queue.front() else {
                break;
            };
            if !data.is_empty() && data.len() + next.len() > BATCH {
                break;
            }
            let frame = self.queue.pop_front().unwrap();
            self.queued -= frame.len();
            self.sent += frame.len();
            if data.is_empty() {
                data = frame;
            } else {
                data.extend(frame);
            }
        }
        data
    }
}

#[derive(Default)]
struct Inner {
    state: Mutex<State>,
    changed: Notify,
}
#[derive(Clone)]
pub struct Peer(Arc<Inner>);

struct Pending<'a>(&'a Peer, u64);
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        let mut state = self.0 .0.state.lock().unwrap();
        if state.waiting.contains_key(&self.1) {
            if state.push(json!([4, self.1]), &[]).is_err() {
                state.close();
            }
            self.0 .0.changed.notify_one();
        }
    }
}

impl Peer {
    pub fn closed(&self) -> bool {
        self.0.state.lock().unwrap().closed
    }
    pub fn same_peer(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
    pub fn connect(io: impl AsyncRead + AsyncWrite + Send + Unpin + 'static) -> (Self, Inbox) {
        let peer = Self(Arc::default());
        let (tx, rx) = mpsc::channel(MAX_CALLS);
        let driver = peer.clone();
        tokio::spawn(async move {
            let (input, output) = tokio::io::split(io);
            tokio::select! {
                _ = driver.read(BufReader::new(input), &tx) => (),
                _ = driver.write(output) => (),
                _ = tx.closed() => (),
            }
            driver.close();
        });
        (peer, rx)
    }
    pub fn close(&self) {
        self.0.state.lock().unwrap().close();
        self.0.changed.notify_one();
    }
    pub async fn call(&self, name: &str, input: Value, bytes: &[u8]) -> Result<Reply> {
        let (tx, rx) = oneshot::channel();
        let id = {
            let mut state = self.0.state.lock().unwrap();
            if state.waiting.len() >= MAX_CALLS || state.seq == MAX_ID {
                return Err("rpc_busy".into());
            }
            state.seq += 1;
            let id = state.seq;
            state.push(json!([1, id, name, input]), bytes)?;
            state.waiting.insert(id, tx);
            id
        };
        let _cancel = Pending(self, id);
        self.0.changed.notify_one();
        rx.await.unwrap_or_else(|_| Err("rpc_closed".into()))
    }
    pub fn notify(&self, value: Value) -> Result<()> {
        let mut state = self.0.state.lock().unwrap();
        let result = state.push(json!([5, 0, value]), &[]);
        if result.is_err() {
            state.close();
        }
        self.0.changed.notify_one();
        result
    }
    async fn write(&self, mut output: impl AsyncWrite + Unpin) -> io::Result<()> {
        loop {
            let data = {
                let mut state = self.0.state.lock().unwrap();
                if state.closed {
                    return Ok(());
                }
                state.batch()
            };
            if data.is_empty() {
                self.0.changed.notified().await;
            } else {
                output.write_all(&data).await?;
            }
        }
    }
    async fn read(
        &self,
        mut input: impl AsyncRead + Unpin,
        tx: &mpsc::Sender<Incoming>,
    ) -> Result<()> {
        let quota = Arc::new(Semaphore::new(2 * LIMIT));
        loop {
            let n = input
                .read_u32()
                .await
                .map_err(|_| Error::from("rpc_closed"))? as usize;
            let json = input
                .read_u32()
                .await
                .map_err(|_| Error::from("rpc_closed"))? as usize;
            if json == 0 || n > LIMIT {
                return Err("invalid_rpc_frame".into());
            }
            if n == 0 {
                let mut state = self.0.state.lock().unwrap();
                if json > state.sent {
                    return Err("invalid_rpc_frame".into());
                }
                state.sent -= json;
            } else {
                if json > n {
                    return Err("invalid_rpc_frame".into());
                }
                let mut body = vec![0; n];
                input
                    .read_exact(&mut body)
                    .await
                    .map_err(|_| Error::from("rpc_closed"))?;
                let message: Value = serde_json::from_slice(&body[..json])
                    .map_err(|_| Error::from("invalid_rpc_frame"))?;
                let bytes = body.split_off(json);
                self.dispatch(tx, &quota, message, bytes, n + HEADER)?;
            }
            self.0.changed.notify_one();
        }
    }
    fn dispatch(
        &self,
        tx: &mpsc::Sender<Incoming>,
        quota: &Arc<Semaphore>,
        mut message: Value,
        bytes: Vec<u8>,
        size: usize,
    ) -> Result<()> {
        let invalid = || Error::from("invalid_rpc_frame");
        let id = message[1]
            .as_u64()
            .filter(|id| *id <= MAX_ID)
            .ok_or_else(invalid)?;
        let kind = message[0].as_u64().ok_or_else(invalid)?;
        let mut state = self.0.state.lock().unwrap();
        if state.closed {
            return Err("rpc_closed".into());
        }
        state.ack += size;
        match kind {
            1 | 5 => {
                if kind == 1 && state.running.contains_key(&id) {
                    return Err(invalid());
                }
                let Ok(permit) = quota.clone().try_acquire_many_owned(size as u32) else {
                    return Err("rpc_overflow".into());
                };
                let (value, request) = if kind == 1 {
                    let method = message[2].as_str().ok_or_else(invalid)?.to_owned();
                    if state.running.len() >= MAX_CALLS {
                        return state.push(json!([3, id, "rpc_busy"]), &[]);
                    }
                    let (cancel, cancelled) = watch::channel(false);
                    state.running.insert(id, cancel);
                    (
                        message.get_mut(3).map(Value::take).unwrap_or_default(),
                        Some(Request {
                            peer: self.clone(),
                            id,
                            method,
                            cancelled,
                        }),
                    )
                } else {
                    (
                        message.get_mut(2).map(Value::take).unwrap_or_default(),
                        None,
                    )
                };
                drop(state);
                tx.try_send(Incoming {
                    value,
                    bytes,
                    request,
                    _quota: permit,
                })
                .map_err(|_| Error::from("rpc_busy"))?;
            }
            2 | 3 => {
                let send = state.waiting.remove(&id).ok_or_else(invalid)?;
                let value = message.get_mut(2).map(Value::take).unwrap_or_default();
                let result = if kind == 2 {
                    Ok(Reply { value, bytes })
                } else {
                    Err(Error {
                        code: value.as_str().ok_or_else(invalid)?.into(),
                        detail: message[3].clone(),
                    })
                };
                let _ = send.send(result);
            }
            4 => {
                if let Some(stop) = state.running.get(&id) {
                    let _ = stop.send(true);
                }
            }
            _ => return Err(invalid()),
        }
        Ok(())
    }
}

#[cfg(all(unix, feature = "test-support"))]
pub async fn exercise(script: &str, run: impl AsyncFnOnce(Peer, Inbox) -> bool) {
    use std::{
        os::{fd::OwnedFd, unix::net::UnixStream},
        process::{Command, Stdio},
        time::Duration,
    };
    use tokio::time::timeout;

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::{io::duplex, time::timeout};

    #[tokio::test]
    async fn nested_call_and_binary_reply_across_window() {
        let (a, b) = duplex(1024);
        let (a, mut aa) = Peer::connect(a);
        let (b, mut bb) = Peer::connect(b);
        let body = vec![0x54; WINDOW + 1];
        let handle = tokio::spawn(async move {
            let mut message = bb.recv().await.unwrap();
            let req = message.request.take().unwrap();
            assert_eq!(req.method, "prepare");
            assert_eq!(message.bytes.len(), WINDOW + 1);
            let reverse = b.call("read", json!(42), &[]).await.unwrap();
            assert_eq!(reverse.value, 43);
            req.answer(Ok(Reply {
                value: Value::Null,
                bytes: message.bytes,
            }));
            bb
        });
        let task = tokio::spawn(async move {
            let mut message = aa.recv().await.unwrap();
            assert_eq!(message.value, 42);
            message.request.take().unwrap().answer(Ok(json!(43).into()));
            aa
        });
        let result = timeout(
            Duration::from_secs(10),
            a.call("prepare", Value::Null, &body),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(result.bytes, body);
        let _ = handle.await.unwrap();
        let _ = task.await.unwrap();
    }

    #[tokio::test]
    async fn cancellation_keeps_the_slot_until_answer() {
        let (a, b) = duplex(64);
        let (a, _aa) = Peer::connect(a);
        let (b, mut bb) = Peer::connect(b);
        let mut request = {
            let call = a.call("start", Value::Null, &[]);
            tokio::select! {
                _ = call => panic!("no reply yet"),
                incoming = bb.recv() => incoming.unwrap().request.unwrap()
            }
        };
        timeout(Duration::from_secs(1), request.cancelled())
            .await
            .unwrap();
        assert_eq!(a.0.state.lock().unwrap().waiting.len(), 1);
        request.answer(Err("aborted".into()));
        b.notify(json!("released")).unwrap();
        assert_eq!(
            a.call("huge", Value::Null, &vec![0; LIMIT])
                .await
                .unwrap_err()
                .code,
            "rpc_overflow"
        );
        let mut aa = _aa;
        assert_eq!(aa.recv().await.unwrap().value, "released");
        assert_eq!(a.0.state.lock().unwrap().waiting.len(), 0);
    }

    #[tokio::test]
    async fn unknown_method_and_invalid_credit() {
        let (a, b) = duplex(128);
        let (a, mut aa) = Peer::connect(a);
        let (b, mut bb) = Peer::connect(b);
        let (result, _) = tokio::join!(a.call("missing", json!({}), &[]), async {
            let msg = bb.recv().await.unwrap();
            msg.request.unwrap().answer(Err("method_not_found".into()));
        });
        assert_eq!(result.unwrap_err().code, "method_not_found");
        b.close();
        assert!(aa.recv().await.is_none());
        let (a, mut b) = duplex(1);
        let (_peer, mut rx) = Peer::connect(a);
        b.write_all(&[0, 0, 0, 0, 0, 0, 0, 1]).await.unwrap();
        assert!(rx.recv().await.is_none());
    }
}
