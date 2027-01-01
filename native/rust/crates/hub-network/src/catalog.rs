//! The workspace resolves manifests and matches Hono paths. The service
//! commits the corresponding endpoint set as a unit. A match alone conveys
//! no authority: dispatch also needs the exact active binding and stream.
use super::{Id, Result, State};
use net_hublink::{CancelCode, StreamKind};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    plugin: String,
    generation: u64,
    seq: u64,
}

#[cfg(test)]
impl Binding {
    pub(crate) fn test(plugin: &str, generation: u64, seq: u64) -> Self {
        Self {
            plugin: plugin.to_string(),
            generation,
            seq,
        }
    }
}

#[derive(Debug, Deserialize, Eq, PartialEq, Hash)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Endpoint {
    Route { method: String, path: String },
    Forward,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Command {
    Register {
        binding: Binding,
        endpoints: Vec<Endpoint>,
    },
    Withdraw {
        binding: Binding,
    },
    Grant {
        binding: Binding,
        endpoint: Endpoint,
        session: Id,
        stream: Id,
    },
}

struct Registration {
    identity: Binding,
    serial: u64,
    endpoints: HashSet<Endpoint>,
}

#[derive(Default)]
pub(super) struct Directory {
    bindings: HashMap<String, Registration>,
    serial: u64,
    seq: u64,
}

impl Directory {
    pub(super) fn reset(&mut self) {
        self.bindings.clear();
        self.seq = 0;
        // Grants still draining in the native data plane must not alias
        // bindings created by the next workspace.
    }

    pub(super) fn count(&self) -> usize {
        self.bindings.len()
    }
    pub(super) fn revision(&self) -> u64 {
        self.serial
    }

    fn register(&mut self, binding: Binding, endpoints: Vec<Endpoint>) -> Result<()> {
        if binding.plugin.is_empty()
            || binding.generation == 0
            || binding.seq <= self.seq
            || self.bindings.contains_key(&binding.plugin)
        {
            return Err("invalid_binding".into());
        }
        let mut keys = HashSet::new();
        for endpoint in endpoints {
            if self
                .bindings
                .values()
                .any(|entry| entry.endpoints.contains(&endpoint))
                || !keys.insert(endpoint)
            {
                return Err("endpoint_conflict".into());
            }
        }
        self.serial += 1;
        self.seq = binding.seq;
        self.bindings.insert(
            binding.plugin.clone(),
            Registration {
                identity: binding,
                serial: self.serial,
                endpoints: keys,
            },
        );
        Ok(())
    }

    pub(super) fn lookup(&self, binding: &Binding, endpoint: &Endpoint) -> Result<u64> {
        self.bindings
            .get(&binding.plugin)
            .filter(|r| r.identity == *binding && r.endpoints.contains(endpoint))
            .map(|r| r.serial)
            .ok_or("stale_binding".into())
    }

    fn withdraw(&mut self, binding: &Binding) -> Result<u64> {
        if !self
            .bindings
            .get(&binding.plugin)
            .is_some_and(|r| r.identity == *binding)
        {
            return Err("stale_binding".into());
        }
        Ok(self.bindings.remove(&binding.plugin).unwrap().serial)
    }
}

pub(super) enum Lease {
    Pending(u64),
    Granted(u64),
}

impl Lease {
    pub(super) fn is_granted(&self) -> bool {
        matches!(self, Self::Granted(_))
    }
}

impl State {
    pub(super) fn catalog(&mut self, command: Command) -> Result<()> {
        match command {
            Command::Register { binding, endpoints } => self.directory.register(binding, endpoints),
            Command::Withdraw { binding } => {
                let serial = self.directory.withdraw(&binding)?;
                self.machines.withdraw_forwards(serial);
                for stream in self.sessions.values().flat_map(|s| s.streams.values()) {
                    if matches!(stream.lease,Lease::Granted(id) if id==serial) {
                        stream
                            .control
                            .cancel(CancelCode::Cancelled, "plugin_withdrawn");
                    }
                }
                Ok(())
            }
            Command::Grant {
                binding,
                endpoint,
                session,
                stream,
            } => {
                let serial = self.directory.lookup(&binding, &endpoint)?;
                let stream = self
                    .sessions
                    .get_mut(&session)
                    .and_then(|s| s.streams.get_mut(&stream))
                    .ok_or("stream_closed")?;
                if !matches!(stream.lease,Lease::Pending(revision) if serial<=revision)
                    || !matches!(
                        (stream.kind, endpoint),
                        (StreamKind::Forward, Endpoint::Forward)
                            | (
                                StreamKind::Channel
                                    | StreamKind::Upload
                                    | StreamKind::Download
                                    | StreamKind::Request,
                                Endpoint::Route { .. }
                            )
                    )
                {
                    return Err("invalid_grant".into());
                }
                stream.lease = Lease::Granted(serial);
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn binding(seq: u64) -> Binding {
        Binding {
            plugin: "example".to_string(),
            generation: 1,
            seq,
        }
    }
    #[test]
    fn atomic_registration_and_retired_routes() {
        let mut directory = Directory::default();
        let forward = || vec![Endpoint::Forward];
        directory.register(binding(1), forward()).unwrap();
        let other = Binding {
            plugin: "another".to_string(),
            ..binding(2)
        };
        assert!(directory.register(other, forward()).is_err());
        assert!(directory
            .lookup(
                &binding(1),
                &Endpoint::Route {
                    method: "GET".to_string(),
                    path: "/other".to_string(),
                }
            )
            .is_err());
        let prior = directory.withdraw(&binding(1)).unwrap();
        assert!(directory.register(binding(1), forward()).is_err());
        directory.register(binding(3), forward()).unwrap();
        assert!(directory.withdraw(&binding(1)).is_err());
        assert!(directory.lookup(&binding(3), &Endpoint::Forward).unwrap() > prior);
        let old = directory.revision();
        directory.reset();
        directory.register(binding(1), forward()).unwrap();
        assert!(directory.revision() > old);
    }

    #[test]
    fn wire_rejects_removed_dispatch_endpoints_and_digest() {
        let base = serde_json::json!({"plugin": "p", "generation": 1, "seq": 1});
        assert!(serde_json::from_value::<Command>(serde_json::json!({
            "op": "register",
            "binding": base,
            "endpoints": [
                {"kind": "route", "method": "GET", "path": "/api/p"},
                {"kind": "forward"}
            ]
        }))
        .is_ok());
        assert!(serde_json::from_value::<Command>(serde_json::json!({
            "op": "register",
            "binding": base,
            "digest": "a".repeat(64),
            "endpoints": []
        }))
        .is_err());
        assert!(serde_json::from_value::<Command>(serde_json::json!({
            "op": "register",
            "binding": base,
            "endpoints": [{"kind": "event", "name": "ping"}]
        }))
        .is_err());
        assert!(serde_json::from_value::<Command>(serde_json::json!({
            "op": "register",
            "binding": base,
            "endpoints": [{"kind": "agent", "name": "run"}]
        }))
        .is_err());
        assert!(serde_json::from_value::<Command>(serde_json::json!({
            "op": "dispatch",
            "binding": base,
            "endpoint": {"kind": "forward"}
        }))
        .is_err());
    }

    #[tokio::test]
    async fn data_plane_enforces_granted_lease_for_body_and_forward() {
        use crate::{streams::Direction, Network};
        use net_hublink::{
            memory_transport_pair, open_l1_only_session, MuxOptions, OpenStreamOptions, Role,
            StreamKind, HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION,
        };
        use serde_json::json;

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
        let client = link(a, Role::Initiator);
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
        net.bind(peer, 1);
        net.restored();

        let bind = || Binding {
            plugin: "files".to_string(),
            generation: 1,
            seq: 1,
        };
        net.state
            .lock()
            .unwrap()
            .catalog(Command::Register {
                binding: bind(),
                endpoints: vec![
                    Endpoint::Route {
                        method: "POST".to_string(),
                        path: "/upload".to_string(),
                    },
                    Endpoint::Forward,
                ],
            })
            .unwrap();

        let upload_stream = client
            .mux
            .open_stream(OpenStreamOptions {
                kind: StreamKind::Upload,
                ..Default::default()
            })
            .unwrap();
        let open = calls.recv().await.unwrap();
        let upload_id = upload_stream.id();
        open.request.unwrap().answer(Ok(json!(null).into()));

        let err = net
            .body(0, upload_id, Direction::Upload)
            .await
            .err()
            .unwrap();
        assert_eq!(err.code, "invalid_grant");

        net.state
            .lock()
            .unwrap()
            .catalog(Command::Grant {
                binding: bind(),
                endpoint: Endpoint::Route {
                    method: "POST".to_string(),
                    path: "/upload".to_string(),
                },
                session: 0,
                stream: upload_id,
            })
            .unwrap();
        let body = net.body(0, upload_id, Direction::Upload).await.unwrap();
        assert!(body.stream.is_some());
        drop(body);

        let fwd_stream = client
            .mux
            .open_stream(OpenStreamOptions {
                kind: StreamKind::Forward,
                ..Default::default()
            })
            .unwrap();
        let open = calls.recv().await.unwrap();
        let fwd_id = fwd_stream.id();
        open.request.unwrap().answer(Ok(json!(null).into()));

        let err = net.take_stream(0, fwd_id).await.err().unwrap();
        assert_eq!(err.code, "invalid_grant");

        net.state
            .lock()
            .unwrap()
            .catalog(Command::Grant {
                binding: bind(),
                endpoint: Endpoint::Forward,
                session: 0,
                stream: fwd_id,
            })
            .unwrap();
        let taken = net.take_stream(0, fwd_id).await.unwrap();
        assert_eq!(taken.id(), fwd_id);

        net.shutdown();
    }
}
