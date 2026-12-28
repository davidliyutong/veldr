//! Each workspace drains its own outstanding writes before the next one
//! loads a snapshot. The registry and the session gate outlive the workspace.
use super::{Command, Registry};
use host_rpc::Request;
use std::sync::Arc;
use tokio::task::{JoinError, JoinSet};

pub const METHOD: &str = "devices";

pub struct Service {
    registry: Arc<Registry>,
    disconnect: Arc<dyn Fn(&str) + Send + Sync>,
    jobs: JoinSet<()>,
}

impl Service {
    pub fn new(registry: Arc<Registry>, disconnect: impl Fn(&str) + Send + Sync + 'static) -> Self {
        Self {
            registry,
            disconnect: Arc::new(disconnect),
            jobs: JoinSet::new(),
        }
    }

    pub fn handle(&mut self, request: Request, command: Command) -> Result<(), JoinError> {
        while let Some(finished) = self.jobs.try_join_next() {
            finished?;
        }
        if self.jobs.len() >= 64 {
            request.answer(Err("store_busy".into()));
            return Ok(());
        }
        let registry = self.registry.clone();
        let disconnect = self.disconnect.clone();
        self.jobs.spawn_blocking(move || {
            let reply = registry
                .connect()
                .and_then(|mut db| registry.execute(&mut db, command, |id| disconnect(id)));
            request.answer(reply.map(Into::into).map_err(Into::into));
        });
        Ok(())
    }

    pub async fn drain(&mut self) -> Result<(), JoinError> {
        while let Some(finished) = self.jobs.join_next().await {
            finished?;
        }
        Ok(())
    }
}
