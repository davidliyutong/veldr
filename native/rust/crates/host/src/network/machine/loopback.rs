//! Local desktop port forwards. The listener belongs to one registration.
//! A TCP accept requests one machine channel. Neither side reads payload
//! before the workspace has dialled and accepted that specific connection.
use super::{Channel, Id, Network, Reply, Result};
use crate::network::catalog::{Binding, Endpoint};
use host_rpc::{Peer, Request};
use net_splice::{loopback::Loopback, Activity, SpliceConfig};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, io, num::NonZeroU16, sync::Arc, time::Duration};
use tokio::{net::TcpStream, sync::oneshot, task::JoinSet, time};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::network) enum Command {
    Bind {
        binding: Binding,
        port: u16,
        limit: NonZeroU16,
    },
    Resolve {
        listener: Id,
        ticket: Id,
        channel: Option<Id>,
    },
    Close {
        listener: Id,
    },
}

pub(super) struct Grant {
    pub(super) serial: u64,
    pending: HashMap<Id, oneshot::Sender<Channel>>,
    socket: Arc<Loopback>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Grant {
    fn drop(&mut self) {
        self.socket.close();
    }
}

struct Listener {
    id: Id,
    socket: Arc<Loopback>,
    peer: Peer,
    activity: Activity,
    limit: usize,
}

impl Network {
    pub(in crate::network) fn loopback(&self, cmd: Command, request: Request) {
        let result = match cmd {
            Command::Bind {
                binding,
                port,
                limit,
            } => {
                let net = self.clone();
                let peer = self.peer.current();
                tokio::spawn(async move {
                    let result = match peer {
                        Ok(peer) => net.bind_local(peer, binding, port, limit).await,
                        Err(e) => Err(e),
                    };
                    request.answer(result);
                });
                return;
            }
            Command::Close { listener } => {
                let grant = self
                    .state
                    .lock()
                    .unwrap()
                    .machines
                    .loopbacks
                    .remove(&listener);
                if let Some(mut grant) = grant {
                    grant.socket.close();
                    // Drain the listener task before acknowledging its retirement.
                    tokio::spawn(async move {
                        let _ = (&mut grant.task).await;
                        request.answer(Ok(Value::Null.into()));
                    });
                    return;
                }
                Ok(Value::Null.into())
            }
            Command::Resolve {
                listener,
                ticket,
                channel,
            } => self.route_local(listener, ticket, channel),
        };
        request.answer(result);
    }

    async fn bind_local(
        &self,
        peer: Peer,
        binding: Binding,
        port: u16,
        limit: NonZeroU16,
    ) -> Result<Reply> {
        let serial = {
            let state = self.state.lock().unwrap();
            if !state.sessions.contains_key(&0)
                || state.desktop_closed
                || (port != 0 && port < 1024)
            {
                return Err("forward_local_only".into());
            }
            state.directory.lookup(&binding, &Endpoint::Forward)?
        };
        let socket = Loopback::bind(port).await.map_err(|e| match e.kind() {
            io::ErrorKind::AddrInUse => "EADDRINUSE",
            _ => "listen",
        })?;
        let port = socket.port;
        let socket = Arc::new(socket);
        let id = {
            let mut state = self.state.lock().unwrap();
            if !state.sessions.contains_key(&0)
                || state.desktop_closed
                || !self.peer.is_current(&peer)
                || state.directory.lookup(&binding, &Endpoint::Forward)? != serial
            {
                return Err("stale_binding".into());
            }
            state.next = state.next.checked_add(1).ok_or("listener_limit")?;
            let id = state.next;
            let listener = Listener {
                id,
                socket: socket.clone(),
                peer,
                activity: Activity::default(),
                limit: limit.get().into(),
            };
            state.machines.loopbacks.insert(
                id,
                Grant {
                    serial,
                    pending: HashMap::new(),
                    socket,
                    task: tokio::spawn(listener.run(self.clone())),
                },
            );
            id
        };
        Ok(json!({"listener":id,"port":port}).into())
    }

    fn route_local(&self, id: Id, ticket: Id, channel: Option<Id>) -> Result<Reply> {
        // Consume the dial result even after the listener or its request
        // retired. A late result must never be available for another accept.
        let channel = channel.map(|key| self.take_channel(key)).transpose()?;
        let pending = self
            .state
            .lock()
            .unwrap()
            .machines
            .loopbacks
            .get_mut(&id)
            .and_then(|l| l.pending.remove(&ticket));
        if let (Some(pending), Some(target)) = (pending, channel) {
            let _ = pending.send(target);
        }
        Ok(Value::Null.into())
    }
}

impl Listener {
    async fn run(self, net: Network) {
        let mut tasks = JoinSet::new();
        let mut tick = time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        let mut last: Id = 0;
        loop {
            let mut ticket = None;
            tokio::select! {
                biased;
                Some(ended) = tasks.join_next(), if !tasks.is_empty() => {
                    let Ok((key,total)) = ended else {break};
                    let mut state=net.state.lock().unwrap();
                    state.traffic.forward += total;
                    if let Some(grant)=state.machines.loopbacks.get_mut(&self.id) {
                        grant.pending.remove(&key);
                    }
                },
                _ = tick.tick(), if !tasks.is_empty()=> {
                    if self.activity.idle_ms() > 1000 { continue; }
                }
                accepted=self.socket.accept() => {
                    let client = match accepted {
                        Ok(Some(client)) => client,
                        Ok(None) => return,
                        Err(_) => break,
                    };
                    if tasks.len() >= self.limit {continue;}
                    let Some(key)=last.checked_add(1u32) else {break};
                    last=key;
                    let (tx,rx)=oneshot::channel();
                    {
                        let mut state=net.state.lock().unwrap();
                        let Some(grant)=state.machines.loopbacks.get_mut(&self.id) else {return};
                        grant.pending.insert(key,tx);
                    }
                    ticket=Some(key);
                    let activity=self.activity.clone();
                    let socket=self.socket.clone();
                    tasks.spawn(async move {
                        let bytes=tokio::select! {
                            biased;
                            _=socket.closed()=>0,
                            n=carry(client,rx,activity)=>n,
                        };
                        (key,bytes)
                    });
                }
            }
            if self
                .peer
                .notify(
                    json!({"op":"loopback","listener":self.id,"connections":tasks.len(),
                "idleMs":self.activity.idle_ms(),"ticket":ticket}),
                )
                .is_err()
            {
                break;
            }
        }
        net.state
            .lock()
            .unwrap()
            .machines
            .loopbacks
            .remove(&self.id);
        let _ = self
            .peer
            .notify(json!({"op":"listenerFailed","listener":self.id}));
    }
}

async fn carry(client: TcpStream, rx: oneshot::Receiver<Channel>, activity: Activity) -> u64 {
    let Ok(Ok(target)) = time::timeout(Duration::from_secs(30), rx).await else {
        return 0;
    };
    let (read, write) = client.into_split();
    let mut config = SpliceConfig::with_cancel(target.stop).with_half_close_timeout_ms(Some(
        net_yamux::DEFAULT_STREAM_CLOSE_TIMEOUT.as_millis() as u32,
    ));
    config.activity = Some(activity);
    let report = net_splice::splice_split(
        read,
        write,
        target.input.into_inner(),
        target.output.into_inner(),
        config,
    )
    .await;
    report.metrics.a_to_b_bytes + report.metrics.b_to_a_bytes
}
