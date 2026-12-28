//! Stable, same-user Unix listeners wake an extension host without exposing
//! its private endpoint. Registration comes only from that host's startup.
use crate::{
    session::{Endpoint, Supervisor},
    Result,
};
use machine_sys::service::{uid, Identity, PublishedSocket};
use serde_json::json;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{copy_bidirectional, AsyncReadExt},
    net::{UnixListener, UnixStream},
    task::JoinSet,
    time::{timeout, Instant},
};

struct State {
    active: usize,
    last: Instant,
    retired: bool,
}
#[derive(Clone)]
pub struct Activity(Arc<Mutex<State>>);
impl Default for Activity {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(State {
            active: 0,
            last: Instant::now(),
            retired: false,
        })))
    }
}
pub(super) struct Lease(Arc<Mutex<State>>);
impl Drop for Lease {
    fn drop(&mut self) {
        let mut state = self.0.lock().unwrap();
        state.active -= 1;
        state.last = Instant::now();
    }
}
impl Activity {
    pub(super) fn acquire(&self) -> Option<Lease> {
        let mut state = self.0.lock().unwrap();
        if state.retired {
            return None;
        }
        state.active += 1;
        Some(Lease(self.0.clone()))
    }
    pub fn busy(&self) -> bool {
        self.0.lock().unwrap().active != 0
    }
    pub fn idle(&self) -> bool {
        let s = self.0.lock().unwrap();
        s.active == 0 && !s.retired && s.last.elapsed() >= Duration::from_secs(60)
    }
    pub fn retire_if_idle(&self) -> bool {
        let mut s = self.0.lock().unwrap();
        if s.active != 0 || s.last.elapsed() < Duration::from_secs(60) {
            return false;
        }
        s.retired = true;
        true
    }
    pub fn postpone(&self) {
        self.0.lock().unwrap().last = Instant::now();
    }
}

pub struct Listeners {
    _sockets: Vec<PublishedSocket>,
    tasks: JoinSet<()>,
}
impl Listeners {
    pub fn publish(supervisor: Supervisor, names: &[String]) -> Result<Self> {
        let mut listeners = Self {
            _sockets: Vec::new(),
            tasks: JoinSet::new(),
        };
        for name in names {
            if !name.ends_with(".sock")
                || name.contains('/')
                || matches!(name.as_str(), "node.sock" | "hc.sock" | "env.sock")
            {
                return Err("invalid service socket".into());
            }
            let (mut socket, listener) = PublishedSocket::stage(&supervisor.run)?;
            let listener = UnixListener::from_std(listener)?;
            socket.publish(name)?;
            listeners._sockets.push(socket);
            listeners
                .tasks
                .spawn(listen(listener, supervisor.clone(), name.clone()));
        }
        Ok(listeners)
    }
}

async fn listen(listener: UnixListener, supervisor: Supervisor, name: String) {
    let mut jobs = JoinSet::new();
    loop {
        tokio::select! {
            Some(_)=jobs.join_next(), if !jobs.is_empty()=>{},
            result=listener.accept(), if jobs.len()<64=>{
                let Ok((socket,_))=result else{tokio::time::sleep(Duration::from_secs(1)).await;continue;};
                let service=supervisor.clone();
                let name=name.clone();
                jobs.spawn(async move{let _=route(socket,service,name).await;});
            }
        }
    }
}

async fn route(mut socket: UnixStream, mut supervisor: Supervisor, name: String) -> Result<()> {
    let caller = Identity::peer(&socket)?;
    let acquire = async {
        loop {
            let current = supervisor.endpoints.borrow_and_update().clone();
            if let Some(endpoint) = current {
                if let Some(lease) = endpoint.activity.acquire() {
                    return Ok::<(Endpoint, Lease), tokio::sync::watch::error::RecvError>((
                        endpoint, lease,
                    ));
                }
            }
            let _ = supervisor.wake.try_send(());
            supervisor.endpoints.changed().await?;
        }
    };
    let (endpoint, _lease) = timeout(Duration::from_secs(15), acquire).await??;
    if !caller.live() {
        return Err("local client retired".into());
    }
    let mut host = endpoint
        .attach(json!({"type":"local","name":name,"pid":caller.pid,"uid":uid()}))
        .await?;
    if timeout(Duration::from_secs(5), host.read_u8()).await?? != 1 {
        return Err("service unavailable".into());
    }
    copy_bidirectional(&mut socket, &mut host).await?;
    Ok(())
}
