// One listener per namespace. The machine host may be replaced independently
// of the listener. Each admitted connection captures one host generation.
use crate::{
    cache::Cache,
    dial::{self, Node},
    paths, startup, Image, Result,
};
use host_rpc::{Inbox, Peer};
use machine_services::{
    activation::Activity,
    session::{Endpoint, EndpointState},
    transport,
};
use machine_sys::service::{lock_file, PublishedSocket};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    fs::{self, File},
    future::Future,
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, MetadataExt},
    },
    path::{Path, PathBuf},
    pin::Pin,
    process::{self, Child},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, SystemTime},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::{mpsc, oneshot, watch, Semaphore},
    task::{JoinHandle, JoinSet},
    time::{self, timeout, Instant},
};

const HANDSHAKE: Duration = Duration::from_secs(10);
const IDLE: Duration = Duration::from_secs(15);
const IDLE_HOST: Duration = Duration::from_secs(60);
const IDLE_RPC: Duration = Duration::from_secs(2);
const IDLE_SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
const ACTIVE_SHUTDOWN_GRACE: Duration = Duration::from_secs(20);
const RESTART_WINDOW: Duration = Duration::from_secs(60);
const MAX_RESTARTS: usize = 3;
const RETRY_BACKOFF_BASE: Duration = Duration::from_millis(200);
const RETRY_BACKOFF_MAX: Duration = Duration::from_secs(1);
const RESTART_HOST_TIMEOUT: Duration = Duration::from_secs(35);
const DRAIN: Duration = Duration::from_secs(600);
const MAX_CONCURRENT_RESTARTS: usize = 4;

static STOP: AtomicBool = AtomicBool::new(false);
extern "C" fn stop(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed)
}

enum ChildProcess {
    Os(Child),
    #[cfg(test)]
    Mock(tests::MockChild),
}

impl ChildProcess {
    fn id(&self) -> u32 {
        match self {
            Self::Os(child) => child.id(),
            #[cfg(test)]
            Self::Mock(child) => child.pid,
        }
    }
    fn has_exited(&mut self) -> bool {
        match self {
            Self::Os(child) => !matches!(child.try_wait(), Ok(None)),
            #[cfg(test)]
            Self::Mock(child) => child.exited.load(Ordering::Acquire),
        }
    }
    fn kill_and_reap(&mut self) {
        match self {
            Self::Os(child) => {
                if !matches!(child.try_wait(), Ok(Some(_))) {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
            #[cfg(test)]
            Self::Mock(child) => {
                if !child.exited.load(Ordering::Acquire) {
                    child.killed.store(true, Ordering::Release);
                    child.exited.store(true, Ordering::Release);
                }
            }
        }
    }
}

struct Host {
    child: ChildProcess,
    control: Peer,
    events: Inbox,
    path: PathBuf,
    activity: Activity,
}

impl Drop for Host {
    fn drop(&mut self) {
        self.control.close();
        self.child.kill_and_reap();
        let _ = fs::remove_file(&self.path);
    }
}

impl Host {
    fn endpoint(&self) -> Endpoint {
        Endpoint {
            path: self.path.clone(),
            pid: self.child.id(),
            activity: self.activity.clone(),
        }
    }
    async fn shutdown(mut self, grace: Duration) {
        let _ = self.control.notify(json!("stop"));
        let _ = timeout(grace, async {
            while !self.child.has_exited() {
                time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
    }
}

#[derive(Clone)]
struct SupervisorConfig {
    handshake: Duration,
    idle_after: Duration,
    idle_rpc: Duration,
    idle_shutdown_grace: Duration,
    active_shutdown_grace: Duration,
    restart_window: Duration,
    max_restarts: usize,
    retry_backoff_base: Duration,
    retry_backoff_max: Duration,
    tick: Duration,
}

impl Default for SupervisorConfig {
    fn default() -> Self {
        Self {
            handshake: HANDSHAKE,
            idle_after: IDLE_HOST,
            idle_rpc: IDLE_RPC,
            idle_shutdown_grace: IDLE_SHUTDOWN_GRACE,
            active_shutdown_grace: ACTIVE_SHUTDOWN_GRACE,
            restart_window: RESTART_WINDOW,
            max_restarts: MAX_RESTARTS,
            retry_backoff_base: RETRY_BACKOFF_BASE,
            retry_backoff_max: RETRY_BACKOFF_MAX,
            tick: Duration::from_millis(100),
        }
    }
}

impl SupervisorConfig {
    fn retry_backoff(&self, step: u32) -> Duration {
        let factor = 1u32.checked_shl(step.min(10)).unwrap_or(u32::MAX);
        self.retry_backoff_base
            .saturating_mul(factor)
            .min(self.retry_backoff_max)
    }
}

enum HostCommand {
    Restart(oneshot::Sender<Result<()>>),
    Retire(Option<Node>),
    Shutdown,
}

trait HostSpawner: Send + Sync + 'static {
    fn spawn(&self) -> Pin<Box<dyn Future<Output = Result<Host>> + Send + '_>>;
    fn build(&self) -> &str;
}

struct LauncherSpawner {
    services: Arc<machine_services::Services>,
    run: PathBuf,
    build: String,
}

impl HostSpawner for LauncherSpawner {
    fn spawn(&self) -> Pin<Box<dyn Future<Output = Result<Host>> + Send + '_>> {
        Box::pin(async move {
            let (child, parent) = self.services.launcher.extension().await?;
            let path = self.run.join(format!("m{}", child.id()));
            let (control, events) = Peer::connect(parent);
            Ok(Host {
                child: ChildProcess::Os(child),
                control,
                events,
                path,
                activity: Activity::default(),
            })
        })
    }
    fn build(&self) -> &str {
        &self.build
    }
}

struct BusyGuard(Arc<AtomicBool>);
impl BusyGuard {
    fn enter(flag: &Arc<AtomicBool>) -> Self {
        flag.store(true, Ordering::Release);
        Self(flag.clone())
    }
}
impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct HostSupervisorHandle {
    wake: mpsc::Sender<()>,
    commands: mpsc::Sender<HostCommand>,
    endpoints: watch::Receiver<EndpointState>,
    busy: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl HostSupervisorHandle {
    fn is_busy(&self) -> bool {
        self.busy.load(Ordering::Acquire)
            || matches!(&*self.endpoints.borrow(), EndpointState::Ready(ep) if ep.activity.busy())
    }
}

enum LaunchOutcome {
    Ready(Host),
    Failed(Box<dyn std::error::Error + Send + Sync>),
    Preempted,
}

struct HostSupervisor<S: HostSpawner> {
    spawner: S,
    config: SupervisorConfig,
    publish: watch::Sender<EndpointState>,
    demand: mpsc::Receiver<()>,
    commands: mpsc::Receiver<HostCommand>,
    deferred: VecDeque<HostCommand>,
    busy: Arc<AtomicBool>,
    host: Option<Host>,
    restarts: VecDeque<Instant>,
    paused: bool,
    retired: bool,
}

impl<S: HostSpawner> HostSupervisor<S> {
    fn spawn(spawner: S, config: SupervisorConfig) -> HostSupervisorHandle {
        let (publish, endpoints) = watch::channel(EndpointState::Absent);
        let (wake, demand) = mpsc::channel(1);
        let (commands_tx, commands_rx) = mpsc::channel(16);
        let busy = Arc::new(AtomicBool::new(false));
        let supervisor = Self {
            spawner,
            config,
            publish,
            demand,
            commands: commands_rx,
            deferred: VecDeque::new(),
            busy: busy.clone(),
            host: None,
            restarts: VecDeque::new(),
            paused: false,
            retired: false,
        };
        let task = tokio::spawn(supervisor.run());
        HostSupervisorHandle {
            wake,
            commands: commands_tx,
            endpoints,
            busy,
            task,
        }
    }

    async fn run(mut self) {
        let mut tick = time::interval(self.config.tick);
        tick.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
        loop {
            if let Some(cmd) = self.next_deferred() {
                if self.handle_command(cmd).await {
                    return;
                }
                continue;
            }
            tokio::select! {
                biased;
                cmd = self.commands.recv() => match cmd {
                    Some(cmd) => {
                        if self.handle_command(cmd).await {
                            return;
                        }
                    }
                    None => {
                        self.retired = true;
                        self.fail_deferred_restarts("node stopping");
                        self.shutdown_host(self.config.active_shutdown_grace).await;
                        return;
                    }
                },
                message = async { self.host.as_mut().unwrap().events.recv().await }, if self.host.is_some() => {
                    match message {
                        Some(event) => {
                            if let Some(call) = event.request {
                                call.answer(Err("method_not_found".into()));
                            }
                        }
                        None => {
                            self.publish.send_replace(EndpointState::Absent);
                            drop(self.host.take());
                            if !self.retired {
                                self.ensure_host(true).await;
                            }
                        }
                    }
                }
                wake = self.demand.recv() => {
                    if wake.is_some() && !self.retired && !self.paused && self.host.is_none() {
                        self.ensure_host(false).await;
                    }
                }
                _ = tick.tick() => {
                    self.on_tick().await;
                }
            }
        }
    }

    fn next_deferred(&mut self) -> Option<HostCommand> {
        if let Some(pos) = self
            .deferred
            .iter()
            .position(|c| matches!(c, HostCommand::Retire(_) | HostCommand::Shutdown))
        {
            return self.deferred.remove(pos);
        }
        self.deferred.pop_front()
    }

    fn fail_deferred_restarts(&mut self, reason: &str) {
        let mut remaining = VecDeque::with_capacity(self.deferred.len());
        while let Some(cmd) = self.deferred.pop_front() {
            match cmd {
                HostCommand::Restart(reply) => {
                    let _ = reply.send(Err(reason.into()));
                }
                other => remaining.push_back(other),
            }
        }
        self.deferred = remaining;
    }

    fn prune_restarts(&mut self) {
        let now = Instant::now();
        let window = self.config.restart_window;
        self.restarts.retain(|t| now.duration_since(*t) < window);
    }

    async fn shutdown_host(&mut self, grace: Duration) {
        self.publish.send_replace(EndpointState::Absent);
        if let Some(host) = self.host.take() {
            host.shutdown(grace).await;
        }
    }

    async fn handle_command(&mut self, cmd: HostCommand) -> bool {
        match cmd {
            HostCommand::Shutdown => {
                self.retired = true;
                self.fail_deferred_restarts("node stopping");
                self.shutdown_host(self.config.active_shutdown_grace).await;
                true
            }
            HostCommand::Retire(node) => {
                self.retired = true;
                self.fail_deferred_restarts("node retired");
                if let Some(node) = node {
                    if let Some(active) = &self.host {
                        let _ = active.control.notify(json!({"retire": node}));
                    }
                }
                if self
                    .host
                    .as_ref()
                    .is_some_and(|h| h.activity.retire_if_unused())
                {
                    self.shutdown_host(self.config.idle_shutdown_grace).await;
                }
                false
            }
            HostCommand::Restart(reply) => {
                self.handle_restart(reply).await;
                false
            }
        }
    }

    async fn handle_restart(&mut self, reply: oneshot::Sender<Result<()>>) {
        if self.retired {
            let _ = reply.send(Err("node retired".into()));
            return;
        }
        let _busy = BusyGuard::enter(&self.busy);
        self.paused = false;
        self.restarts.clear();
        self.shutdown_host(self.config.active_shutdown_grace).await;
        while let Ok(cmd) = self.commands.try_recv() {
            self.deferred.push_back(cmd);
        }
        if self.has_terminal_deferred() {
            let reason = if self
                .deferred
                .iter()
                .any(|c| matches!(c, HostCommand::Shutdown))
            {
                "node stopping"
            } else {
                "node retired"
            };
            let _ = reply.send(Err(reason.into()));
            return;
        }
        match self.launch_interruptible(false).await {
            LaunchOutcome::Ready(next) => {
                self.publish
                    .send_replace(EndpointState::Ready(next.endpoint()));
                self.host = Some(next);
                let _ = reply.send(Ok(()));
            }
            LaunchOutcome::Failed(e) => {
                let _ = reply.send(Err(e));
            }
            LaunchOutcome::Preempted => {
                let reason = if self
                    .deferred
                    .iter()
                    .any(|c| matches!(c, HostCommand::Shutdown))
                {
                    "node stopping"
                } else {
                    "node retired"
                };
                let _ = reply.send(Err(reason.into()));
            }
        }
    }

    fn has_terminal_deferred(&self) -> bool {
        self.deferred
            .iter()
            .any(|c| matches!(c, HostCommand::Retire(_) | HostCommand::Shutdown))
    }

    async fn ensure_host(&mut self, automatic: bool) {
        let _busy = BusyGuard::enter(&self.busy);
        let mut backoff_step = 0u32;
        let need_restart_slot = automatic;
        let mut need_backoff = automatic;
        loop {
            self.prune_restarts();
            if self.restarts.len() >= self.config.max_restarts {
                self.paused = true;
                self.publish.send_replace(EndpointState::Paused);
                eprintln!("machine host restart limit reached");
                return;
            }
            if need_backoff {
                let delay = self.config.retry_backoff(backoff_step);
                backoff_step = backoff_step.saturating_add(1);
                if !self.sleep_interruptible(delay).await {
                    return;
                }
                self.prune_restarts();
                if self.restarts.len() >= self.config.max_restarts {
                    self.paused = true;
                    self.publish.send_replace(EndpointState::Paused);
                    eprintln!("machine host restart limit reached");
                    return;
                }
            }
            if need_restart_slot {
                self.restarts.push_back(Instant::now());
            }
            match self.launch_interruptible(true).await {
                LaunchOutcome::Ready(next) => {
                    self.publish
                        .send_replace(EndpointState::Ready(next.endpoint()));
                    self.host = Some(next);
                    return;
                }
                LaunchOutcome::Failed(e) => {
                    eprintln!("machine host restart failed: {e}");
                    if !need_restart_slot {
                        self.restarts.push_back(Instant::now());
                    }
                    need_backoff = true;
                }
                LaunchOutcome::Preempted => return,
            }
        }
    }

    async fn sleep_interruptible(&mut self, delay: Duration) -> bool {
        let sleep = time::sleep(delay);
        tokio::pin!(sleep);
        tokio::select! {
            biased;
            cmd = self.commands.recv() => {
                match cmd {
                    Some(cmd) => self.deferred.push_back(cmd),
                    None => self.deferred.push_back(HostCommand::Shutdown),
                }
                false
            }
            _ = &mut sleep => true,
        }
    }

    async fn launch_interruptible(&mut self, preempt_on_restart: bool) -> LaunchOutcome {
        let spawn = self.spawner.spawn();
        tokio::pin!(spawn);
        let mut host = loop {
            tokio::select! {
                biased;
                cmd = self.commands.recv() => match cmd {
                    Some(cmd) if preempt_on_restart || matches!(cmd, HostCommand::Retire(_) | HostCommand::Shutdown) => {
                        self.deferred.push_back(cmd);
                        return LaunchOutcome::Preempted;
                    }
                    Some(cmd) => self.deferred.push_back(cmd),
                    None => {
                        self.deferred.push_back(HostCommand::Shutdown);
                        return LaunchOutcome::Preempted;
                    }
                },
                result = &mut spawn => match result {
                    Ok(host) => break host,
                    Err(e) => return LaunchOutcome::Failed(e),
                },
            }
        };
        let deadline = time::sleep(self.config.handshake);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                biased;
                cmd = self.commands.recv() => match cmd {
                    Some(cmd) if preempt_on_restart || matches!(cmd, HostCommand::Retire(_) | HostCommand::Shutdown) => {
                        self.deferred.push_back(cmd);
                        return LaunchOutcome::Preempted;
                    }
                    Some(cmd) => self.deferred.push_back(cmd),
                    None => {
                        self.deferred.push_back(HostCommand::Shutdown);
                        return LaunchOutcome::Preempted;
                    }
                },
                _ = &mut deadline => {
                    return LaunchOutcome::Failed("machine host handshake timed out".into());
                }
                event = host.events.recv() => match event {
                    Some(event) if event.request.is_none() && event.value["ready"] == self.spawner.build() => {
                        return LaunchOutcome::Ready(host);
                    }
                    Some(_) => {
                        return LaunchOutcome::Failed("machine host identity mismatch".into());
                    }
                    None => {
                        return LaunchOutcome::Failed("machine host exited before handshake".into());
                    }
                },
            }
        }
    }

    async fn on_tick(&mut self) {
        if self.retired {
            if self
                .host
                .as_ref()
                .is_some_and(|h| h.activity.retire_if_unused())
            {
                self.shutdown_host(self.config.idle_shutdown_grace).await;
            }
            return;
        }
        let idle_after = self.config.idle_after;
        let Some(control) = self
            .host
            .as_ref()
            .filter(|h| h.activity.idle_for(idle_after))
            .map(|h| h.control.clone())
        else {
            return;
        };
        // Dual idle confirmation: ask TS Agent.canSuspend() while staying
        // interruptible by Restart, Retire, and Shutdown commands.
        let idle_call = control.call("idle", json!(null), &[]);
        let deadline = time::sleep(self.config.idle_rpc);
        tokio::pin!(idle_call);
        tokio::pin!(deadline);
        let idle_ok = tokio::select! {
            biased;
            cmd = self.commands.recv() => {
                match cmd {
                    Some(cmd) => self.deferred.push_back(cmd),
                    None => self.deferred.push_back(HostCommand::Shutdown),
                }
                return;
            }
            _ = &mut deadline => false,
            res = &mut idle_call => matches!(res, Ok(reply) if reply.value == true),
        };
        if let Some(active) = &self.host {
            if idle_ok && active.activity.retire_if_idle_for(idle_after) {
                self.shutdown_host(self.config.idle_shutdown_grace).await;
            } else {
                active.activity.postpone();
            }
        }
    }
}

struct Service<'a> {
    image: &'a Image<'static>,
    cache: &'a Cache,
    installation: &'a Path,
    build: &'a str,
    instance: &'a str,
    run: PathBuf,
    me: Node,
}

impl Service<'_> {
    fn namespace(&self) -> Result<machine_services::Namespace<'_>> {
        Ok(machine_services::Namespace {
            factory: self.factory()?,
            build: self.build,
            slug: self.image.slug,
            version: self.image.version,
            target: self.image.target,
            instance: self.instance,
            host_id: paths::host_id(),
            home: paths::home()?,
            base: paths::base(self.image.slug, self.instance)?,
            host: paths::host_dir(self.image.slug, self.instance)?,
            run: self.run.clone(),
            executable: self.cache.core.clone(),
            installation: self.installation.to_owned(),
            record: self.image.record,
            payload: self.image.bytes,
        })
    }
    // Re-open the immutable source handle, never the replaceable install
    // path. Disk I/O must not block the mux of a surviving connection.
    fn factory(&self) -> Result<machine_services::CommandFactory> {
        let source = self.cache.source.try_clone()?;
        let image = *self.image;
        let build = self.build.to_owned();
        Ok(Arc::new(move || {
            let cache = crate::cache::open(&image, &mut source.try_clone()?, &build)?;
            crate::release_pages(image.bytes);
            Ok(startup::command(&cache))
        }))
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Hello {
    Serve {
        client: Option<String>,
        ssh_connection: Option<String>,
    },
    Stop,
    Probe,
    #[serde(rename = "restart-host")]
    RestartHost,
    Takeover {
        node: Node,
    },
}
type Request = (BufReader<UnixStream>, Hello);
async fn read_hello(stream: UnixStream, tx: mpsc::Sender<Request>) -> Result<()> {
    let peer = machine_sys::peer_cred(stream.as_raw_fd())?;
    if peer.uid != unsafe { libc::geteuid() } {
        return Err("foreign socket peer".into());
    }
    let mut conn = BufReader::new(stream);
    let mut line = Vec::new();
    (&mut conn)
        .take(1 << 20)
        .read_until(b'\n', &mut line)
        .await?;
    if line.last() != Some(&b'\n') {
        return Err("invalid node hello".into());
    }
    let hello = serde_json::from_slice(&line)?;
    if let Hello::Takeover { node } = &hello {
        if peer.pid <= 0 || node.pid != Some(peer.pid as u32) {
            return Err("takeover caller changed".into());
        }
    }
    let _ = tx.send((conn, hello)).await;
    Ok(())
}

struct LoopConfig<P, U, S, R, H, O> {
    listener: UnixListener,
    published: P,
    me: Node,
    host_sup: HostSupervisorHandle,
    retire: watch::Sender<bool>,
    incoming: mpsc::Receiver<transport::Offer>,
    uninstalled: U,
    should_stop: S,
    on_retire: R,
    on_serve: H,
    on_upgrade: O,
    idle_timeout: Duration,
    drain_timeout: Duration,
}

async fn accept_loop<P, U, S, R, RF, H, HF, O, OF>(cfg: LoopConfig<P, U, S, R, H, O>) -> Result<i32>
where
    U: Future<Output = ()>,
    S: Fn() -> bool,
    R: Fn() -> RF,
    RF: Future<Output = ()> + Send,
    H: Fn(BufReader<UnixStream>, Value, String) -> HF,
    HF: Future<Output = ()> + Send + 'static,
    O: Fn(transport::Offer) -> OF,
    OF: Future<Output = ()> + Send + 'static,
{
    let LoopConfig {
        listener,
        published,
        me,
        host_sup,
        retire,
        mut incoming,
        uninstalled,
        should_stop,
        on_retire,
        on_serve,
        on_upgrade,
        idle_timeout,
        drain_timeout,
    } = cfg;
    let mut published = Some((listener, published));
    let mut tasks = JoinSet::new();
    let restart_slots = Arc::new(Semaphore::new(MAX_CONCURRENT_RESTARTS));
    let (tx, mut requests) = mpsc::channel::<Request>(64);
    let mut tick = time::interval(Duration::from_millis(100));
    let mut idle = Instant::now() + idle_timeout;
    let mut drain = None;
    tokio::pin!(uninstalled);
    let reply = format!("{}\n", json!({"ok":true,"node":me}));

    enum Event {
        Tick,
        Uninstalled,
        Accepted(UnixStream),
        Upgrade(Box<transport::Offer>),
        Command(Request),
    }

    loop {
        let event = tokio::select! {
            _ = tick.tick() => Event::Tick,
            _ = &mut uninstalled, if published.is_some() => Event::Uninstalled,
            accepted = async { published.as_ref().unwrap().0.accept().await }, if published.is_some() && tasks.len() < 256 => Event::Accepted(accepted?.0),
            Some(_) = tasks.join_next(), if !tasks.is_empty() => continue,
            Some(offer) = incoming.recv(), if published.is_some() && tasks.len() < 256 => Event::Upgrade(Box::new(offer)),
            Some(request) = requests.recv() => Event::Command(request),
        };
        match event {
            Event::Uninstalled => {
                retire.send_replace(true);
                on_retire().await;
                let _ = host_sup.commands.try_send(HostCommand::Retire(None));
                published.take();
                incoming.close();
                drain = Some(Instant::now() + drain_timeout);
            }
            Event::Tick => {
                let now = Instant::now();
                if should_stop() || drain.is_some_and(|deadline| now >= deadline) {
                    break;
                }
                if !tasks.is_empty() || !requests.is_empty() || host_sup.is_busy() {
                    idle = now + idle_timeout;
                } else if published.is_none() || now >= idle {
                    break;
                }
            }
            Event::Upgrade(offer) => {
                tasks.spawn(on_upgrade(*offer));
            }
            Event::Accepted(socket) => {
                let tx = tx.clone();
                tasks.spawn(async move {
                    let _ = timeout(HANDSHAKE, read_hello(socket, tx)).await;
                });
            }
            Event::Command((mut conn, op)) => {
                if published.is_none() {
                    continue;
                }
                idle = Instant::now() + idle_timeout;
                match op {
                    Hello::Probe => {
                        let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                    }
                    Hello::Stop => {
                        let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                        break;
                    }
                    Hello::RestartHost => {
                        let reply = reply.clone();
                        let commands = host_sup.commands.clone();
                        let slots = restart_slots.clone();
                        tasks.spawn(async move {
                            let Ok(_permit) = slots.acquire_owned().await else {
                                return;
                            };
                            let (done_tx, done_rx) = oneshot::channel();
                            let result = match commands.send(HostCommand::Restart(done_tx)).await {
                                Ok(()) => match done_rx.await {
                                    Ok(res) => res,
                                    Err(_) => Err("supervisor stopped".into()),
                                },
                                Err(_) => Err("supervisor stopped".into()),
                            };
                            match result {
                                Ok(()) => {
                                    let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                                }
                                Err(e) => {
                                    let error = json!({"ok":false,"error":e.to_string()});
                                    let _ = conn
                                        .get_mut()
                                        .write_all(format!("{error}\n").as_bytes())
                                        .await;
                                }
                            }
                        });
                    }
                    Hello::Takeover { node } => {
                        if node.build != me.build && !node.newer(&me) {
                            let _ = conn
                                .get_mut()
                                .write_all(b"{\"ok\":false,\"error\":\"newer node running\"}\n")
                                .await;
                            continue;
                        }
                        // Service ownership passes between native nodes only.
                        // A loaded extension can notify its plugins, but neither
                        // node waits for that process to acknowledge the switch.
                        retire.send_replace(true);
                        on_retire().await;
                        let _ = host_sup.commands.try_send(HostCommand::Retire(Some(node)));
                        published.take();
                        incoming.close();
                        drain = Some(Instant::now() + drain_timeout);
                        let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                    }
                    Hello::Serve {
                        client,
                        ssh_connection,
                    } => {
                        let hello = json!({"type":"session","client":client,"ssh_connection":ssh_connection,"node_generation":me.generation});
                        tasks.spawn(on_serve(conn, hello, reply.clone()));
                    }
                }
            }
        }
    }
    retire.send_replace(true);
    on_retire().await;
    drop(published);
    let _ = host_sup.commands.send(HostCommand::Shutdown).await;
    let _ = host_sup.task.await;
    tasks.shutdown().await;
    Ok(0)
}

async fn service(s: Service<'_>, takeover: bool) -> Result<i32> {
    let listener_lock = lock_file(&s.run.join("node.lock"))?;
    let occupied = match listener_lock.try_lock() {
        Ok(()) => false,
        Err(fs::TryLockError::WouldBlock) if takeover => true,
        Err(fs::TryLockError::WouldBlock) => return Ok(0),
        Err(e) => return Err(e.into()),
    };
    let lease = lock_file(&s.run.join("node.clients.lock"))?;
    lease.try_lock_shared()?;
    let (mut socket, listener) = PublishedSocket::stage(&s.run)?;
    let listener = UnixListener::from_std(listener)?;
    let services = machine_services::Services::open(s.namespace()?)?;
    let handover = occupied && services.preflight().await?;
    if occupied {
        let req = format!("{}\n", json!({"op":"takeover","node":s.me}));
        dial::connect(&s.run.join("node.sock"), req.as_bytes(), HANDSHAKE)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while let Err(e) = listener_lock.try_lock() {
            if Instant::now() >= deadline {
                return Err(e.into());
            }
            time::sleep(Duration::from_millis(20)).await;
        }
    }
    let host_sup = HostSupervisor::spawn(
        LauncherSpawner {
            services: services.clone(),
            run: s.run.clone(),
            build: s.build.to_owned(),
        },
        SupervisorConfig::default(),
    );
    let (retire, _) = watch::channel(false);
    let supervisor = {
        let services = services.clone();
        let run = s.run.clone();
        let wake = host_sup.wake.clone();
        let endpoints = host_sup.endpoints.clone();
        let retiring = retire.subscribe();
        move || machine_services::session::Supervisor {
            services: services.clone(),
            run: run.clone(),
            wake: wake.clone(),
            endpoints: endpoints.clone(),
            retiring: retiring.clone(),
        }
    };
    let running = match services.activate(supervisor(), handover).await {
        Ok(running) => running,
        Err(e) => {
            let _ = host_sup.commands.send(HostCommand::Shutdown).await;
            let _ = host_sup.task.await;
            return Err(e);
        }
    };
    if let Err(e) = socket.publish("node.sock") {
        let _ = host_sup.commands.send(HostCommand::Shutdown).await;
        let _ = host_sup.task.await;
        return Err(e.into());
    }
    let (offers, incoming) = transport::Offers::channel();
    // A shared home can stall indefinitely. Keep one asynchronous probe
    // outside the mux reactor and never pile up a queue of stat calls.
    let uninstalled = async {
        loop {
            time::sleep(Duration::from_secs(1)).await;
            if matches!(tokio::fs::try_exists(s.installation).await, Ok(false)) {
                return;
            }
        }
    };
    eprintln!(
        "serving {} (build {}, pid {})",
        s.run.join("node.sock").display(),
        s.me.build,
        process::id()
    );
    let retire_services = services.clone();
    let serve_sup = supervisor.clone();
    let serve_offers = offers.clone();
    let upgrade_sup = supervisor;
    let upgrade_offers = offers;
    accept_loop(LoopConfig {
        listener,
        published: (socket, running, listener_lock),
        me: s.me,
        host_sup,
        retire,
        incoming,
        uninstalled,
        should_stop: || STOP.load(Ordering::Relaxed),
        on_retire: move || {
            let services = retire_services.clone();
            async move {
                services.retire().await;
            }
        },
        on_serve: move |conn, hello, reply| {
            let endpoints = serve_sup();
            let offers = serve_offers.clone();
            async move {
                if let Err(e) =
                    machine_services::session::serve(conn, endpoints, hello, reply, offers).await
                {
                    eprintln!("session: {e}");
                }
            }
        },
        on_upgrade: move |offer: transport::Offer| {
            let endpoints = upgrade_sup();
            let offers = upgrade_offers.clone();
            async move {
                if let Ok((mux, hello)) = offer.accept().await {
                    let _ = machine_services::session::relay(&mux, offers, endpoints, hello).await;
                    mux.close();
                }
            }
        },
        idle_timeout: IDLE,
        drain_timeout: DRAIN,
    })
    .await
}

pub fn run(
    image: &Image<'static>,
    cache: &Cache,
    exe: &Path,
    build: &str,
    options: machine_services::admin::Options<'_>,
) -> Result<Option<i32>> {
    let instance = options.instance;
    if !paths::valid(instance) {
        return Err("invalid instance name".into());
    }
    let run = paths::run(image.slug, instance)?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&run)?;
    let m = run.symlink_metadata()?;
    if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
        return Err("unsafe node directory".into());
    }
    // A retained transport may belong to a previous listener or to a
    // different machine behind the same SSH alias, even with a shared home.
    let mut generation = [0u8; 16];
    std::io::Read::read_exact(&mut File::open("/dev/urandom")?, &mut generation)?;
    let me = Node {
        generation: Some(hex::encode(generation)),
        build: build[..12].into(),
        version: image.version.into(),
        exe_time: cache
            .core
            .metadata()?
            .modified()?
            .duration_since(SystemTime::UNIX_EPOCH)?
            .as_nanos() as f64,
        pid: Some(process::id()),
    };
    let s = Service {
        image,
        cache,
        installation: exe,
        build,
        instance,
        run,
        me,
    };
    let runtime = crate::service_runtime()?;
    let result = match options.mode {
        machine_services::admin::Mode::Serve { takeover } => {
            for sig in [libc::SIGTERM, libc::SIGINT] {
                unsafe {
                    libc::signal(sig, stop as *const () as libc::sighandler_t);
                }
            }
            unsafe {
                libc::signal(libc::SIGHUP, libc::SIG_IGN);
            }
            runtime.block_on(service(s, takeover)).map(Some)
        }
        machine_services::admin::Mode::Stop(command) => {
            runtime.block_on(command.run(s.namespace()?, |socket| {
                dial::connect(socket, b"{\"op\":\"stop\"}\n", HANDSHAKE)?;
                Ok(())
            }))
        }
    };
    runtime.shutdown_timeout(Duration::from_secs(1));
    result
}

pub fn restart_host(slug: &str, args: &[String]) -> Result<i32> {
    let instance = match args {
        [] => "",
        [flag, value] if flag == "--instance" => value,
        [flag] if flag.starts_with("--instance=") => &flag[11..],
        _ => return Ok(2),
    };
    let socket = paths::run(slug, instance)?.join("node.sock");
    dial::connect(
        &socket,
        b"{\"op\":\"restart-host\"}\n",
        RESTART_HOST_TIMEOUT,
    )?;
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicU32, AtomicUsize},
        Mutex,
    };
    use tokio::sync::Notify;

    pub(super) struct MockChild {
        pub(super) pid: u32,
        pub(super) exited: Arc<AtomicBool>,
        pub(super) killed: Arc<AtomicBool>,
    }

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(prefix: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "{prefix}-{}-{}",
                process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct MockHostHandle {
        exited: Arc<AtomicBool>,
        killed: Arc<AtomicBool>,
        retired: Arc<Mutex<Option<Value>>>,
        stopped: Arc<Notify>,
        peer: Peer,
    }

    impl MockHostHandle {
        fn crash(&self) {
            self.exited.store(true, Ordering::Release);
            self.peer.close();
        }
    }

    fn make_mock_host(
        dir: &Path,
        pid: u32,
        build: &str,
        send_ready: bool,
        stop_delay: Option<Duration>,
        idle_behavior: Arc<dyn Fn() -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>,
    ) -> (Host, MockHostHandle) {
        let (node_io, host_io) = tokio::io::duplex(4096);
        let (control, events) = Peer::connect(node_io);
        let (host_peer, mut host_inbox) = Peer::connect(host_io);
        let exited = Arc::new(AtomicBool::new(false));
        let killed = Arc::new(AtomicBool::new(false));
        let retired = Arc::new(Mutex::new(None));
        let stopped = Arc::new(Notify::new());
        if send_ready {
            host_peer.notify(json!({"ready": build})).unwrap();
        }
        let exited_task = exited.clone();
        let retired_task = retired.clone();
        let stopped_task = stopped.clone();
        let peer_task = host_peer.clone();
        tokio::spawn(async move {
            while let Some(msg) = host_inbox.recv().await {
                if let Some(req) = msg.request {
                    if req.method == "idle" {
                        let answer = idle_behavior().await;
                        req.answer(Ok(json!(answer).into()));
                    } else {
                        req.answer(Err("method_not_found".into()));
                    }
                    continue;
                }
                if msg.value == "stop" {
                    stopped_task.notify_waiters();
                    if let Some(delay) = stop_delay {
                        if !delay.is_zero() {
                            time::sleep(delay).await;
                        }
                        exited_task.store(true, Ordering::Release);
                        peer_task.close();
                        break;
                    }
                } else if msg.value.get("retire").is_some() {
                    *retired_task.lock().unwrap() = Some(msg.value["retire"].clone());
                }
            }
        });
        let host = Host {
            child: ChildProcess::Mock(MockChild {
                pid,
                exited: exited.clone(),
                killed: killed.clone(),
            }),
            control,
            events,
            path: dir.join(format!("m{pid}")),
            activity: Activity::default(),
        };
        let handle = MockHostHandle {
            exited,
            killed,
            retired,
            stopped,
            peer: host_peer,
        };
        (host, handle)
    }

    type SpawnFn =
        Arc<dyn Fn(usize) -> Pin<Box<dyn Future<Output = Result<Host>> + Send>> + Send + Sync>;

    struct FnSpawner {
        build: String,
        calls: Arc<AtomicUsize>,
        func: SpawnFn,
    }

    impl HostSpawner for FnSpawner {
        fn spawn(&self) -> Pin<Box<dyn Future<Output = Result<Host>> + Send + '_>> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            (self.func)(n)
        }
        fn build(&self) -> &str {
            &self.build
        }
    }

    fn test_node(version: &str, build: &str) -> Node {
        Node {
            build: build.into(),
            version: version.into(),
            exe_time: 1.0,
            pid: Some(process::id()),
            generation: Some("gen-test".into()),
        }
    }

    async fn send_node_op(sock: &Path, op: Value) -> Value {
        let mut stream = UnixStream::connect(sock).await.unwrap();
        stream
            .write_all(format!("{op}\n").as_bytes())
            .await
            .unwrap();
        let mut line = String::new();
        BufReader::new(&mut stream)
            .read_line(&mut line)
            .await
            .unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn fast_config() -> SupervisorConfig {
        SupervisorConfig {
            handshake: Duration::from_secs(2),
            idle_after: Duration::from_secs(60),
            idle_rpc: Duration::from_millis(500),
            idle_shutdown_grace: Duration::from_millis(300),
            active_shutdown_grace: Duration::from_millis(500),
            restart_window: Duration::from_secs(60),
            max_restarts: 3,
            retry_backoff_base: Duration::from_millis(30),
            retry_backoff_max: Duration::from_millis(120),
            tick: Duration::from_millis(20),
        }
    }

    #[tokio::test]
    async fn probe_and_accept_stay_responsive_during_slow_host_start_and_restart() {
        let dir = TempDir::new("ns-probe");
        let sock = dir.0.join("n.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let gate1 = Arc::new(Notify::new());
        let gate2 = Arc::new(Notify::new());
        let started1 = Arc::new(Notify::new());
        let started2 = Arc::new(Notify::new());

        let dir_path = dir.0.clone();
        let g1 = gate1.clone();
        let g2 = gate2.clone();
        let s1 = started1.clone();
        let s2 = started2.clone();
        let pid_seq = Arc::new(AtomicU32::new(100));
        let spawner = FnSpawner {
            build: "build-000000000001".into(),
            calls: Arc::new(AtomicUsize::new(0)),
            func: Arc::new(move |n| {
                let dir_path = dir_path.clone();
                let g1 = g1.clone();
                let g2 = g2.clone();
                let s1 = s1.clone();
                let s2 = s2.clone();
                let pid = pid_seq.fetch_add(1, Ordering::Relaxed);
                Box::pin(async move {
                    if n == 0 {
                        s1.notify_one();
                        g1.notified().await;
                    } else if n == 1 {
                        s2.notify_one();
                        g2.notified().await;
                    }
                    let (host, _handle) = make_mock_host(
                        &dir_path,
                        pid,
                        "build-000000000001",
                        true,
                        Some(Duration::ZERO),
                        Arc::new(|| Box::pin(async { false })),
                    );
                    Ok(host)
                })
            }),
        };

        let host_sup = HostSupervisor::spawn(spawner, fast_config());
        let wake = host_sup.wake.clone();
        let mut endpoints = host_sup.endpoints.clone();
        let (retire, _) = watch::channel(false);
        let (_offers, incoming) = transport::Offers::channel();

        let loop_task = tokio::spawn(accept_loop(LoopConfig {
            listener,
            published: (),
            me: test_node("1.0.0", "build-000000"),
            host_sup,
            retire,
            incoming,
            uninstalled: std::future::pending::<()>(),
            should_stop: || false,
            on_retire: || async {},
            on_serve: |_, _, _| async {},
            on_upgrade: |_| async {},
            idle_timeout: Duration::from_secs(30),
            drain_timeout: Duration::from_secs(60),
        }));

        // 1. Trigger a slow initial host start and confirm Probe responds immediately.
        wake.try_send(()).unwrap();
        timeout(Duration::from_secs(1), started1.notified())
            .await
            .unwrap();
        let t0 = Instant::now();
        let probe = timeout(
            Duration::from_millis(500),
            send_node_op(&sock, json!({"op":"probe"})),
        )
        .await
        .unwrap();
        assert_eq!(probe["ok"], true);
        assert!(t0.elapsed() < Duration::from_millis(500));

        // Release start #1 and wait for Ready.
        gate1.notify_one();
        timeout(Duration::from_secs(1), async {
            while !matches!(*endpoints.borrow_and_update(), EndpointState::Ready(_)) {
                endpoints.changed().await.unwrap();
            }
        })
        .await
        .unwrap();

        // 2. Start a slow RestartHost and confirm Probe STILL responds immediately.
        let sock_restart = sock.clone();
        let restart_req =
            tokio::spawn(
                async move { send_node_op(&sock_restart, json!({"op":"restart-host"})).await },
            );
        timeout(Duration::from_secs(1), started2.notified())
            .await
            .unwrap();
        let t1 = Instant::now();
        let probe2 = timeout(
            Duration::from_millis(500),
            send_node_op(&sock, json!({"op":"probe"})),
        )
        .await
        .unwrap();
        assert_eq!(probe2["ok"], true);
        assert!(t1.elapsed() < Duration::from_millis(500));

        // Release start #2 and verify RestartHost finishes with ok: true.
        gate2.notify_one();
        let restart_reply = timeout(Duration::from_secs(2), restart_req)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(restart_reply["ok"], true);

        // Clean stop.
        let stop_reply = timeout(
            Duration::from_secs(1),
            send_node_op(&sock, json!({"op":"stop"})),
        )
        .await
        .unwrap();
        assert_eq!(stop_reply["ok"], true);
        assert_eq!(
            timeout(Duration::from_secs(2), loop_task)
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn crash_loop_counts_initial_wake_failures_and_pauses_with_backoff() {
        let dir = TempDir::new("ns-crash");
        let calls = Arc::new(AtomicUsize::new(0));
        let times = Arc::new(Mutex::new(Vec::<Instant>::new()));
        let fail_mode = Arc::new(AtomicBool::new(true));
        let handles = Arc::new(Mutex::new(Vec::<MockHostHandle>::new()));

        let dir_path = dir.0.clone();
        let times_c = times.clone();
        let fail_c = fail_mode.clone();
        let handles_c = handles.clone();
        let pid_seq = Arc::new(AtomicU32::new(200));

        let spawner = FnSpawner {
            build: "build-crash".into(),
            calls: calls.clone(),
            func: Arc::new(move |_| {
                let dir_path = dir_path.clone();
                let times_c = times_c.clone();
                let fail_c = fail_c.clone();
                let handles_c = handles_c.clone();
                let pid = pid_seq.fetch_add(1, Ordering::Relaxed);
                Box::pin(async move {
                    times_c.lock().unwrap().push(Instant::now());
                    if fail_c.load(Ordering::Acquire) {
                        return Err("boom".into());
                    }
                    let (host, handle) = make_mock_host(
                        &dir_path,
                        pid,
                        "build-crash",
                        true,
                        Some(Duration::ZERO),
                        Arc::new(|| Box::pin(async { false })),
                    );
                    handles_c.lock().unwrap().push(handle);
                    Ok(host)
                })
            }),
        };

        let mut cfg = fast_config();
        cfg.retry_backoff_base = Duration::from_millis(40);
        cfg.retry_backoff_max = Duration::from_millis(200);
        let sup = HostSupervisor::spawn(spawner, cfg);
        let mut endpoints = sup.endpoints.clone();

        // Initial Wake fails 3 times with backoff -> Paused (counts initial Wake failure cleanly).
        sup.wake.try_send(()).unwrap();
        timeout(Duration::from_secs(2), async {
            while !matches!(*endpoints.borrow_and_update(), EndpointState::Paused) {
                endpoints.changed().await.unwrap();
            }
        })
        .await
        .unwrap();

        assert_eq!(calls.load(Ordering::SeqCst), 3);
        let recorded = times.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3);
        assert!(recorded[1].duration_since(recorded[0]) >= Duration::from_millis(30));
        assert!(recorded[2].duration_since(recorded[1]) >= Duration::from_millis(60));

        // Additional Wake while Paused must not spawn again.
        let _ = sup.wake.try_send(());
        time::sleep(Duration::from_millis(80)).await;
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert!(matches!(*endpoints.borrow(), EndpointState::Paused));

        // Explicit Restart clears Paused and starts a healthy host.
        fail_mode.store(false, Ordering::Release);
        let (tx, rx) = oneshot::channel();
        sup.commands.send(HostCommand::Restart(tx)).await.unwrap();
        timeout(Duration::from_secs(2), rx)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(*endpoints.borrow(), EndpointState::Ready(_)));

        // Running host crashing 3 times triggers 3 automatic restarts, then 4th crash pauses.
        let mut last_pid = 0;
        for _ in 0..4 {
            let pid = timeout(Duration::from_secs(2), async {
                loop {
                    if let EndpointState::Ready(ep) = endpoints.borrow_and_update().clone() {
                        if ep.pid != last_pid {
                            return ep.pid;
                        }
                    }
                    endpoints.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            last_pid = pid;
            let last = handles.lock().unwrap().pop().unwrap();
            last.crash();
        }
        timeout(Duration::from_secs(2), async {
            while !matches!(*endpoints.borrow_and_update(), EndpointState::Paused) {
                endpoints.changed().await.unwrap();
            }
        })
        .await
        .unwrap();

        let _ = sup.commands.send(HostCommand::Shutdown).await;
        sup.task.await.unwrap();
    }

    #[tokio::test]
    async fn takeover_retires_idle_host_promptly_and_waits_for_active_lease() {
        let dir = TempDir::new("ns-takeover");
        let sock = dir.0.join("n.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let handles = Arc::new(Mutex::new(Vec::<MockHostHandle>::new()));
        let dir_path = dir.0.clone();
        let handles_c = handles.clone();
        let pid_seq = Arc::new(AtomicU32::new(300));
        let spawner = FnSpawner {
            build: "build-old000".into(),
            calls: Arc::new(AtomicUsize::new(0)),
            func: Arc::new(move |_| {
                let dir_path = dir_path.clone();
                let handles_c = handles_c.clone();
                let pid = pid_seq.fetch_add(1, Ordering::Relaxed);
                Box::pin(async move {
                    let (host, handle) = make_mock_host(
                        &dir_path,
                        pid,
                        "build-old000",
                        true,
                        Some(Duration::ZERO),
                        Arc::new(|| Box::pin(async { false })),
                    );
                    handles_c.lock().unwrap().push(handle);
                    Ok(host)
                })
            }),
        };

        let host_sup = HostSupervisor::spawn(spawner, fast_config());
        let wake = host_sup.wake.clone();
        let mut endpoints = host_sup.endpoints.clone();
        let (retire, _) = watch::channel(false);
        let (_offers, incoming) = transport::Offers::channel();

        let loop_task = tokio::spawn(accept_loop(LoopConfig {
            listener,
            published: (),
            me: test_node("1.0.0", "build-old000"),
            host_sup,
            retire,
            incoming,
            uninstalled: std::future::pending::<()>(),
            should_stop: || false,
            on_retire: || async {},
            // Keep `serve` alive until client closes socket, simulating an active native drain.
            on_serve: |mut conn: BufReader<UnixStream>, _hello, reply: String| async move {
                let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                let mut buf = [0u8; 16];
                let _ = conn.read(&mut buf).await;
            },
            on_upgrade: |_| async {},
            idle_timeout: Duration::from_secs(30),
            drain_timeout: Duration::from_secs(600),
        }));

        // Establish an active native drain session so the node stays alive after takeover.
        let mut drain_client = UnixStream::connect(&sock).await.unwrap();
        drain_client
            .write_all(b"{\"op\":\"serve\"}\n")
            .await
            .unwrap();
        let mut serve_reply = String::new();
        let mut drain_reader = BufReader::new(&mut drain_client);
        drain_reader.read_line(&mut serve_reply).await.unwrap();
        assert!(serve_reply.contains("\"ok\":true"));

        // Start extension host and acquire an active lease.
        wake.try_send(()).unwrap();
        let ep = timeout(Duration::from_secs(2), async {
            loop {
                if let EndpointState::Ready(ep) = endpoints.borrow_and_update().clone() {
                    return ep;
                }
                endpoints.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
        let lease = ep.activity.acquire().unwrap();
        let host_handle = handles.lock().unwrap().pop().unwrap();

        // Send Takeover from a newer node.
        let successor = test_node("2.0.0", "build-new000");
        let takeover_reply = timeout(
            Duration::from_secs(1),
            send_node_op(&sock, json!({"op":"takeover","node":successor})),
        )
        .await
        .unwrap();
        assert_eq!(takeover_reply["ok"], true);

        // Host must receive {"retire": node}, but remain alive while lease is held.
        timeout(Duration::from_secs(1), async {
            loop {
                if host_handle.retired.lock().unwrap().is_some() {
                    return;
                }
                time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        time::sleep(Duration::from_millis(100)).await;
        assert!(!host_handle.exited.load(Ordering::Acquire));

        // Releasing the lease retires the extension host promptly while native drain continues.
        let retired_at = Instant::now();
        drop(lease);
        timeout(Duration::from_secs(1), async {
            while !matches!(*endpoints.borrow_and_update(), EndpointState::Absent) {
                endpoints.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
        timeout(Duration::from_secs(1), async {
            while !host_handle.exited.load(Ordering::Acquire) {
                time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(retired_at.elapsed() < Duration::from_secs(1));
        assert!(!host_handle.killed.load(Ordering::Acquire));
        assert!(!loop_task.is_finished());

        // End native drain session and verify clean loop exit.
        drop(drain_client);
        assert_eq!(
            timeout(Duration::from_secs(2), loop_task)
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn uninstalled_retires_idle_host_promptly() {
        let dir = TempDir::new("ns-uninst");
        let sock = dir.0.join("n.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let handles = Arc::new(Mutex::new(Vec::<MockHostHandle>::new()));
        let dir_path = dir.0.clone();
        let handles_c = handles.clone();
        let spawner = FnSpawner {
            build: "build-uninst".into(),
            calls: Arc::new(AtomicUsize::new(0)),
            func: Arc::new(move |_| {
                let dir_path = dir_path.clone();
                let handles_c = handles_c.clone();
                Box::pin(async move {
                    let (host, handle) = make_mock_host(
                        &dir_path,
                        401,
                        "build-uninst",
                        true,
                        Some(Duration::ZERO),
                        Arc::new(|| Box::pin(async { false })),
                    );
                    handles_c.lock().unwrap().push(handle);
                    Ok(host)
                })
            }),
        };

        let host_sup = HostSupervisor::spawn(spawner, fast_config());
        let wake = host_sup.wake.clone();
        let mut endpoints = host_sup.endpoints.clone();
        let (retire, _) = watch::channel(false);
        let (_offers, incoming) = transport::Offers::channel();
        let trigger_uninstall = Arc::new(Notify::new());
        let uninst_wait = trigger_uninstall.clone();

        let loop_task = tokio::spawn(accept_loop(LoopConfig {
            listener,
            published: (),
            me: test_node("1.0.0", "build-uninst"),
            host_sup,
            retire,
            incoming,
            uninstalled: async move { uninst_wait.notified().await },
            should_stop: || false,
            on_retire: || async {},
            on_serve: |mut conn: BufReader<UnixStream>, _hello, reply: String| async move {
                let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                let mut buf = [0u8; 16];
                let _ = conn.read(&mut buf).await;
            },
            on_upgrade: |_| async {},
            idle_timeout: Duration::from_secs(30),
            drain_timeout: Duration::from_secs(600),
        }));

        // Open a native drain session and wake an idle extension host.
        let mut drain_client = UnixStream::connect(&sock).await.unwrap();
        drain_client
            .write_all(b"{\"op\":\"serve\"}\n")
            .await
            .unwrap();
        let mut serve_reply = String::new();
        BufReader::new(&mut drain_client)
            .read_line(&mut serve_reply)
            .await
            .unwrap();
        wake.try_send(()).unwrap();
        timeout(Duration::from_secs(2), async {
            while !matches!(*endpoints.borrow_and_update(), EndpointState::Ready(_)) {
                endpoints.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
        let host_handle = handles.lock().unwrap().pop().unwrap();

        // Trigger Uninstalled: idle extension host retires immediately even during 600s drain.
        trigger_uninstall.notify_one();
        timeout(Duration::from_secs(1), async {
            while !host_handle.exited.load(Ordering::Acquire) {
                time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(matches!(*endpoints.borrow(), EndpointState::Absent));
        assert!(!host_handle.killed.load(Ordering::Acquire));

        drop(drain_client);
        assert_eq!(
            timeout(Duration::from_secs(2), loop_task)
                .await
                .unwrap()
                .unwrap()
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn dual_idle_confirmation_respects_agent_reply_and_intervening_activity() {
        let dir = TempDir::new("ns-idle");
        let idle_calls = Arc::new(AtomicUsize::new(0));
        let allow_suspend = Arc::new(AtomicBool::new(false));
        let idle_gate = Arc::new(Notify::new());
        let idle_in_flight = Arc::new(Notify::new());
        let handles = Arc::new(Mutex::new(Vec::<MockHostHandle>::new()));

        let dir_path = dir.0.clone();
        let calls_c = idle_calls.clone();
        let allow_c = allow_suspend.clone();
        let gate_c = idle_gate.clone();
        let in_flight_c = idle_in_flight.clone();
        let handles_c = handles.clone();

        let spawner = FnSpawner {
            build: "build-idle".into(),
            calls: Arc::new(AtomicUsize::new(0)),
            func: Arc::new(move |_| {
                let dir_path = dir_path.clone();
                let calls_c = calls_c.clone();
                let allow_c = allow_c.clone();
                let gate_c = gate_c.clone();
                let in_flight_c = in_flight_c.clone();
                let handles_c = handles_c.clone();
                Box::pin(async move {
                    let (host, handle) = make_mock_host(
                        &dir_path,
                        501,
                        "build-idle",
                        true,
                        Some(Duration::ZERO),
                        Arc::new(move || {
                            let n = calls_c.fetch_add(1, Ordering::SeqCst);
                            let allow_c = allow_c.clone();
                            let gate_c = gate_c.clone();
                            let in_flight_c = in_flight_c.clone();
                            Box::pin(async move {
                                if n == 1 {
                                    in_flight_c.notify_one();
                                    gate_c.notified().await;
                                    return true;
                                }
                                allow_c.load(Ordering::Acquire)
                            })
                        }),
                    );
                    handles_c.lock().unwrap().push(handle);
                    Ok(host)
                })
            }),
        };

        let mut cfg = fast_config();
        cfg.idle_after = Duration::from_millis(60);
        cfg.tick = Duration::from_millis(15);
        let sup = HostSupervisor::spawn(spawner, cfg);
        let mut endpoints = sup.endpoints.clone();

        sup.wake.try_send(()).unwrap();
        let ep = timeout(Duration::from_secs(2), async {
            loop {
                if let EndpointState::Ready(ep) = endpoints.borrow_and_update().clone() {
                    return ep;
                }
                endpoints.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
        let host_handle = handles.lock().unwrap().pop().unwrap();

        // Call 0 returns false -> host stays alive, next call (call 1) arrives after postpone.
        timeout(Duration::from_secs(2), idle_in_flight.notified())
            .await
            .unwrap();
        assert!(!host_handle.exited.load(Ordering::Acquire));

        // While call 1 is in flight, acquire an intervening lease, then let agent reply true.
        let lease = ep.activity.acquire().unwrap();
        idle_gate.notify_one();
        time::sleep(Duration::from_millis(80)).await;
        assert!(!host_handle.exited.load(Ordering::Acquire));
        assert!(matches!(*endpoints.borrow(), EndpointState::Ready(_)));

        // Release lease and allow suspend -> call 2 returns true with no intervening activity -> retires!
        allow_suspend.store(true, Ordering::Release);
        drop(lease);
        timeout(Duration::from_secs(2), async {
            while !host_handle.exited.load(Ordering::Acquire) {
                time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert!(matches!(*endpoints.borrow(), EndpointState::Absent));
        assert!(!host_handle.killed.load(Ordering::Acquire));

        let _ = sup.commands.send(HostCommand::Shutdown).await;
        sup.task.await.unwrap();
    }

    #[tokio::test]
    async fn shutdown_grace_waits_for_slow_exit_and_kills_hung_host() {
        let dir = TempDir::new("ns-grace");

        // 1. Slow clean exit within grace: exits cleanly without SIGKILL.
        let (slow_host, slow_handle) = make_mock_host(
            &dir.0,
            601,
            "build-grace",
            false,
            Some(Duration::from_millis(60)),
            Arc::new(|| Box::pin(async { false })),
        );
        slow_host.shutdown(Duration::from_millis(400)).await;
        assert!(slow_handle.exited.load(Ordering::Acquire));
        assert!(!slow_handle.killed.load(Ordering::Acquire));

        // 2. Hung host exceeding grace: killed and reaped on drop.
        let (hung_host, hung_handle) = make_mock_host(
            &dir.0,
            602,
            "build-grace",
            false,
            None,
            Arc::new(|| Box::pin(async { false })),
        );
        let t0 = Instant::now();
        hung_host.shutdown(Duration::from_millis(80)).await;
        assert!(t0.elapsed() >= Duration::from_millis(70));
        assert!(hung_handle.exited.load(Ordering::Acquire));
        assert!(hung_handle.killed.load(Ordering::Acquire));
        let _ = hung_handle.stopped;
    }
}
