//! Local desktop port forwards. The listener belongs to one registration.
//! A TCP accept requests one machine channel. Neither side reads payload
//! before the workspace has dialled and accepted that specific connection.
use super::{Channel, Id, Network, Reply, Result};
use crate::catalog::{Binding, Endpoint};
use host_rpc::{Peer, Request};
use net_splice::{loopback::Loopback, Activity, SpliceConfig};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, io, num::NonZeroU16, sync::Arc, time::Duration};
use tokio::{net::TcpStream, sync::oneshot, task::JoinSet, time};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Command {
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
    pub(crate) fn loopback(&self, cmd: Command, request: Request) {
        let result = match cmd {
            Command::Bind {
                binding,
                port,
                limit,
            } => {
                let net = self.clone();
                let peer = self.peer.current();
                tokio::spawn(async move {
                    match peer {
                        Ok(peer) => match net.bind_local(peer, binding, port, limit).await {
                            Ok((reply, listener)) => {
                                request.answer(Ok(reply));
                                tokio::spawn(listener.run(net));
                            }
                            Err(e) => request.answer(Err(e)),
                        },
                        Err(e) => request.answer(Err(e)),
                    }
                });
                return;
            }
            Command::Close { listener } => {
                // Grant::drop releases both addresses before processing
                // the next command on the ordered service pipe.
                self.state
                    .lock()
                    .unwrap()
                    .machines
                    .loopbacks
                    .remove(&listener);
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
    ) -> Result<(Reply, Listener)> {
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
        let (id, listener) = {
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
                },
            );
            (id, listener)
        };
        Ok((json!({"listener":id,"port":port}).into(), listener))
    }

    fn route_local(&self, id: Id, ticket: Id, channel: Option<Id>) -> Result<Reply> {
        // Remove the pending TCP accept before taking the machine channel so a
        // failed channel lookup closes the accepted socket immediately instead
        // of leaving carry() waiting out its 30s timeout.
        let pending = self
            .state
            .lock()
            .unwrap()
            .machines
            .loopbacks
            .get_mut(&id)
            .and_then(|l| l.pending.remove(&ticket));
        let channel = channel.map(|key| self.take_channel(key)).transpose()?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{Binding, Command as CatalogCommand, Endpoint};
    use net_hublink::{
        memory_transport_pair, open_l1_only_session, MuxOptions, Role, HUBLINK_API_VERSION,
        HUBLINK_PROTO_VERSION,
    };
    use tokio::io::AsyncReadExt;

    #[tokio::test]
    async fn route_local_drops_pending_ticket_before_failed_take_channel() {
        let (a, b) = memory_transport_pair(Default::default());
        let link = |io, role| {
            open_l1_only_session(
                io,
                MuxOptions::new(role, false),
                HUBLINK_PROTO_VERSION,
                HUBLINK_API_VERSION,
                vec![],
            )
            .unwrap()
        };
        let _client = link(a, Role::Initiator);
        let net = Network::new("desktop", || {});
        net.register(
            &mut net.state.lock().unwrap(),
            0,
            link(b, Role::Responder),
            None,
        );
        let (p_a, p_b) = tokio::io::duplex(8192);
        let (peer, _inbox) = host_rpc::Peer::connect(p_a);
        let (_ws, mut calls) = host_rpc::Peer::connect(p_b);
        net.bind(peer.clone(), 1);
        net.restored();

        let binding = || Binding::test("browser", 1, 1);
        net.state
            .lock()
            .unwrap()
            .catalog(CatalogCommand::Register {
                binding: binding(),
                endpoints: vec![Endpoint::Forward],
            })
            .unwrap();

        let (reply, listener) = net
            .bind_local(peer, binding(), 0, NonZeroU16::new(4).unwrap())
            .await
            .unwrap();
        let listener_id = reply.value["listener"].as_u64().unwrap() as Id;
        let port = reply.value["port"].as_u64().unwrap() as u16;
        tokio::spawn(listener.run(net.clone()));

        let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let accepted = time::timeout(Duration::from_secs(2), calls.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(accepted.value["op"], "loopback");
        let ticket = accepted.value["ticket"].as_u64().unwrap() as Id;

        // Resolving with a non-existent channel ID must fail with stream_closed AND
        // immediately drop the pending oneshot so the TCP client closes right away
        // instead of hanging 30 seconds.
        let err = net
            .route_local(listener_id, ticket, Some(99_999))
            .err()
            .unwrap();
        assert_eq!(err.code, "stream_closed");

        let mut buf = [0u8; 16];
        let n = time::timeout(Duration::from_millis(500), tcp.read(&mut buf))
            .await
            .expect("accepted TCP client should close immediately, not hang 30s")
            .unwrap();
        assert_eq!(n, 0);

        net.shutdown();
    }
}
