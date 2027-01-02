//! Persistent publications belong to the hub. A workspace declares its
//! endpoints and policy, without receiving unauthenticated connections.
use super::{admission::Origin, listen_error, Id, Listener, Network, Reply, Result};
use net_hublink::{accept_server_session, L0Transport};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;
use tokio::sync::oneshot;
#[cfg(unix)]
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

pub(super) const LOCAL: Id = 1;
const WSS: Id = 2;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Limits {
    max_message: usize,
    high: usize,
    low: usize,
    timeout_ms: u64,
}
impl From<Limits> for net_wss::Limits {
    fn from(l: Limits) -> Self {
        Self {
            max_message: l.max_message,
            high: l.high,
            low: l.low,
            timeout: Duration::from_millis(l.timeout_ms),
        }
    }
}

impl Network {
    pub(super) async fn wss(&self, listener: Id, options: net_wss::Listen) -> Result<Reply> {
        if listener != WSS {
            return Err("bad_params".into());
        }
        let owner = self.peer.current()?;
        let (gen, retired) = {
            let mut state = self.state.lock().unwrap();
            if let Some(Listener::Wss {
                options: existing,
                port,
                stop,
                ..
            }) = state.listeners.get(&listener)
            {
                if **existing == options && !stop.is_cancelled() {
                    return Ok(json!({"port":port}).into());
                }
            }
            let retired = state.withdraw(listener);
            let gen = *state.listener_gen.get(&listener).unwrap();
            (gen, retired)
        };
        if let Some(done) = retired {
            let _ = done.await;
        }
        if !self.peer.is_current(&owner)
            || self.state.lock().unwrap().listener_gen.get(&listener) != Some(&gen)
        {
            return Err("retired".into());
        }
        let mut server = net_wss::listen(options.clone())
            .await
            .map_err(listen_error)?;

        let port = server.address.port();
        let stop = server.stop.clone();
        let (finish, done) = oneshot::channel();
        let active = {
            let mut state = self.state.lock().unwrap();
            if !self.peer.is_current(&owner)
                || state.listener_gen.get(&listener) != Some(&gen)
                || state.listeners.contains_key(&listener)
            {
                false
            } else {
                state.listeners.insert(
                    listener,
                    Listener::Wss {
                        options: Box::new(options),
                        port,
                        gen,
                        stop: stop.clone(),
                        done,
                    },
                );
                true
            }
        };
        if !active {
            server.close().await;
            return Err("retired".into());
        }
        let net = self.clone();
        tokio::spawn(async move {
            loop {
                let incoming = tokio::select! {
                    biased;
                    _=stop.cancelled()=>break,
                    item=server.incoming.recv()=>item,
                };
                let Some(conn) = incoming else { break };
                net.offer(
                    listener,
                    conn.transport,
                    false,
                    Some(conn.remote.to_string()),
                    stop.child_token(),
                );
            }
            server.close().await;
            net.finish_wss_listener(listener, gen);
            let _ = finish.send(());
        });
        Ok(json!({ "port":port }).into())
    }

    fn finish_wss_listener(&self, listener: Id, gen: u64) {
        let notify_closed = {
            let mut state = self.state.lock().unwrap();
            if matches!(
                state.listeners.get(&listener),
                Some(Listener::Wss { gen: current, .. }) if *current == gen
            ) {
                state.listeners.remove(&listener);
                state.bump_listener_gen(listener);
                true
            } else {
                false
            }
        };
        if notify_closed {
            let _ = self.peer.notify(json!({
                "op": "listenerClosed",
                "listener": listener,
                "reason": "accept_failed",
            }));
        }
    }

    #[cfg(unix)]
    pub(super) fn socket(&self, listener: Id, path: &str, limit: usize) -> Result<Reply> {
        use net_hublink::socket;
        use std::{path::Path, sync::Arc};
        use tokio::sync::Semaphore;
        if listener != LOCAL || !(1..=4096).contains(&limit) {
            return Err("bad_params".into());
        }
        {
            let mut state = self.state.lock().unwrap();
            if let Some(Listener::Socket {
                path: existing,
                limit: capacity,
                stop,
                ..
            }) = state.listeners.get(&listener)
            {
                if existing == path && *capacity == limit && !stop.is_cancelled() {
                    return Ok(serde_json::Value::Null.into());
                }
            }
            state.withdraw(listener);
        }
        let stop = CancellationToken::new();
        let (binding, mut requests) =
            socket::listen(Path::new(path), limit).map_err(listen_error)?;
        {
            let mut state = self.state.lock().unwrap();
            if state.listeners.contains_key(&listener) {
                return Err("listener_exists".into());
            }
            state.listeners.insert(
                listener,
                Listener::Socket {
                    path: path.into(),
                    limit,
                    stop: stop.clone(),
                    _binding: binding,
                },
            );
        }
        let net = self.clone();
        tokio::spawn(async move {
            // Management has an independent budget. Pending relay handshakes
            // cannot consume the last place for a local stop or revoke.
            let owners = Arc::new(Semaphore::new(8));
            while let Some(request) = requests.recv().await {
                if stop.is_cancelled() {
                    break;
                }
                match request {
                    socket::Incoming::Management { message, reply } => {
                        let Ok(permit) = owners.clone().try_acquire_owned() else {
                            continue;
                        };
                        if let [0, detail @ (0 | 1)] = message.as_ref() {
                            let detail = *detail != 0;
                            let net = net.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                let report = if detail {
                                    net.detailed_report().await
                                } else {
                                    net.report()
                                }
                                .to_string();
                                let _ =
                                    timeout(Duration::from_secs(2), reply.send(report.as_bytes()))
                                        .await;
                            });
                            continue;
                        }
                        let Ok(peer) = net.peer.current() else {
                            continue;
                        };
                        tokio::spawn(async move {
                            let _permit = permit;
                            let call = peer.call(
                                "network",
                                json!({"op":"owner","listener":listener}),
                                &message,
                            );
                            if let Ok(Ok(response)) = timeout(Duration::from_secs(30), call).await {
                                let _ = reply.send(&response.bytes).await;
                            }
                        });
                    }
                    socket::Incoming::Session { relayed, socket } => {
                        if let Ok((transport, _)) = socket.attach() {
                            net.offer(listener, transport, relayed, None, stop.child_token());
                        }
                    }
                }
            }
        });
        Ok(serde_json::Value::Null.into())
    }

    fn offer(
        &self,
        listener: Id,
        wire: L0Transport,
        relayed: bool,
        remote: Option<String>,
        stop: CancellationToken,
    ) {
        let origin = Origin {
            listener,
            remote,
            relayed,
            stop: stop.clone(),
        };
        let (attempt, options) = match self.reserve(origin, wire.sender.is_single_pipe()) {
            Ok(config) => config,
            Err(e) => {
                wire.sender.close(&e.code);
                return;
            }
        };
        let net = self.clone();
        tokio::spawn(async move {
            let sender = wire.sender.clone();
            let handshake = accept_server_session(wire, options, net.lookup(&attempt));
            tokio::select! {
                biased;
                _=stop.cancelled()=>sender.close("unpublished"),
                result=handshake=>{
                    if let Ok(session)=result{let _=net.admit(attempt,session).await;}
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::timeout;

    fn dummy_wss_options(port: u16) -> net_wss::Listen {
        net_wss::Listen {
            host: "127.0.0.1".into(),
            port,
            path: "/hublink".into(),
            cert: vec![],
            key: vec![],
            max_connections: 4,
            limits: net_wss::Limits {
                max_message: 65536,
                high: 32768,
                low: 4096,
                timeout: Duration::from_secs(1),
            },
        }
    }

    #[tokio::test]
    async fn wss_retires_when_listener_gen_advances_during_withdrawal_and_emits_listener_closed_only_on_unexpected_exit(
    ) {
        let net = Network::new("serve", || {});
        let (a, b) = tokio::io::duplex(8192);
        let (peer, _inbox) = host_rpc::Peer::connect(a);
        let (_ws, mut calls) = host_rpc::Peer::connect(b);
        net.bind(peer, 1);

        // 1. Insert a live WSS listener (gen 1), start a replacement wss() that waits on `done`,
        // then advance listener_gen via withdraw(2) before releasing `done` -> wss() returns Err("retired").
        let (finish_old, done_old) = oneshot::channel();
        {
            let mut state = net.state.lock().unwrap();
            let gen = state.bump_listener_gen(WSS);
            state.listeners.insert(
                WSS,
                Listener::Wss {
                    options: Box::new(dummy_wss_options(8443)),
                    port: 8443,
                    gen,
                    stop: CancellationToken::new(),
                    done: done_old,
                },
            );
        }
        let net_clone = net.clone();
        let pending =
            tokio::spawn(async move { net_clone.wss(WSS, dummy_wss_options(9443)).await });
        tokio::task::yield_now().await;
        // Concurrent Stop/Configure bumps listener_gen while wss() is awaiting `done_old`.
        net.state.lock().unwrap().withdraw(WSS);
        let _ = finish_old.send(());
        let err = pending.await.unwrap().unwrap_err();
        assert_eq!(err.code, "retired");
        assert!(!net.state.lock().unwrap().listeners.contains_key(&WSS));

        // 2. Unexpected accept-loop exit with matching gen removes listener and emits listenerClosed.
        let gen2 = {
            let (_tx, done) = oneshot::channel();
            let mut state = net.state.lock().unwrap();
            let gen = state.bump_listener_gen(WSS);
            state.listeners.insert(
                WSS,
                Listener::Wss {
                    options: Box::new(dummy_wss_options(9443)),
                    port: 9443,
                    gen,
                    stop: CancellationToken::new(),
                    done,
                },
            );
            gen
        };
        net.finish_wss_listener(WSS, gen2);
        assert!(!net.state.lock().unwrap().listeners.contains_key(&WSS));
        let ev = timeout(Duration::from_millis(200), calls.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            ev.value,
            json!({"op": "listenerClosed", "listener": WSS, "reason": "accept_failed"})
        );

        // 3. Stale gen exit after intentional withdraw emits no listenerClosed event.
        let gen3 = {
            let (_tx, done) = oneshot::channel();
            let mut state = net.state.lock().unwrap();
            let gen = state.bump_listener_gen(WSS);
            state.listeners.insert(
                WSS,
                Listener::Wss {
                    options: Box::new(dummy_wss_options(9444)),
                    port: 9444,
                    gen,
                    stop: CancellationToken::new(),
                    done,
                },
            );
            gen
        };
        net.state.lock().unwrap().withdraw(WSS);
        net.finish_wss_listener(WSS, gen3);
        assert!(timeout(Duration::from_millis(50), calls.recv())
            .await
            .is_err());
        net.shutdown();
    }
}
