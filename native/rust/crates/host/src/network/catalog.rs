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

#[derive(Debug, Deserialize, Eq, PartialEq, Hash)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Endpoint {
    Route { method: String, path: String },
    Event { name: String },
    Agent { name: String },
    Forward,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Command {
    Register {
        binding: Binding,
        digest: Option<String>,
        endpoints: Vec<Endpoint>,
    },
    Withdraw {
        binding: Binding,
    },
    Dispatch {
        binding: Binding,
        endpoint: Endpoint,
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
        // Keep serials unique across workspace replacements. A retained
        // native viewer must never be withdrawn by a later registration.
    }

    pub(super) fn count(&self) -> usize {
        self.bindings.len()
    }
    pub(super) fn revision(&self) -> u64 {
        self.serial
    }

    fn register(
        &mut self,
        binding: Binding,
        digest: Option<String>,
        endpoints: Vec<Endpoint>,
    ) -> Result<()> {
        if binding.plugin.is_empty()
            || binding.generation == 0
            || binding.seq <= self.seq
            || self.bindings.contains_key(&binding.plugin)
            || digest.is_some_and(|d| d.len() != 64 || !d.bytes().all(|b| b.is_ascii_hexdigit()))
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

impl State {
    pub(super) fn catalog(&mut self, command: Command) -> Result<()> {
        match command {
            Command::Register {
                binding,
                digest,
                endpoints,
            } => self.directory.register(binding, digest, endpoints),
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
            Command::Dispatch { binding, endpoint } => {
                if !matches!(endpoint, Endpoint::Event { .. } | Endpoint::Agent { .. }) {
                    return Err("invalid_endpoint".into());
                }
                self.directory.lookup(&binding, &endpoint).map(|_| ())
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
        directory.register(binding(1), None, forward()).unwrap();
        let other = Binding {
            plugin: "another".to_string(),
            ..binding(2)
        };
        assert!(directory.register(other, None, forward()).is_err());
        assert!(directory
            .lookup(
                &binding(1),
                &Endpoint::Agent {
                    name: "other".to_string()
                }
            )
            .is_err());
        let prior = directory.withdraw(&binding(1)).unwrap();
        assert!(directory.register(binding(1), None, forward()).is_err());
        directory.register(binding(3), None, forward()).unwrap();
        assert!(directory.withdraw(&binding(1)).is_err());
        assert!(directory.lookup(&binding(3), &Endpoint::Forward).unwrap() > prior);
        let old = directory.revision();
        directory.reset();
        directory.register(binding(1), None, forward()).unwrap();
        assert!(directory.revision() > old);
    }
}
