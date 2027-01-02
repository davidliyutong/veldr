//! Private bootstrap for the shared extension runtime and isolated service
//! activators. The image owner supplies a verified command for each launch.
use crate::{runtime::Namespace, Result};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::{net::UnixStream as Socket, process::CommandExt},
    },
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tokio::net::UnixStream;

pub type CommandFactory = Arc<dyn Fn() -> Result<Command> + Send + Sync>;

/// Owns a spawned OS child across async handoff boundaries; if dropped
/// before the caller explicitly takes ownership (`into_inner`), sends
/// non-blocking SIGKILL and reaps off the reactor thread.
pub struct SpawnedChild(Option<std::process::Child>);

impl SpawnedChild {
    pub fn into_inner(mut self) -> std::process::Child {
        self.0.take().expect("child already taken")
    }

    fn kill_and_reap_sync(mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for SpawnedChild {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            if let Ok(h) = tokio::runtime::Handle::try_current() {
                h.spawn_blocking(move || {
                    let _ = child.wait();
                });
            } else {
                let _ = child.wait();
            }
        }
    }
}

struct SpawnedServiceChild(Option<(tokio::process::Child, tokio::runtime::Handle)>);

impl SpawnedServiceChild {
    fn into_inner(mut self) -> tokio::process::Child {
        self.0.take().expect("service child already taken").0
    }
}

impl Drop for SpawnedServiceChild {
    fn drop(&mut self) {
        if let Some((mut child, rt)) = self.0.take() {
            let _ = child.start_kill();
            rt.spawn(async move {
                let _ = child.wait().await;
            });
        }
    }
}

struct Prepared {
    cmd: Command,
    parent: Socket,
    // Keep bootstrap fd open in the parent until after spawn completes.
    _bootstrap: Socket,
}

fn prepare_sync(
    factory: &CommandFactory,
    instance: &str,
    context: &Value,
    id: Option<&str>,
) -> Result<Prepared> {
    let mut cmd = factory()?;
    let (parent, control) = Socket::pair()?;
    let (mut startup, bootstrap) = Socket::pair()?;
    let role = if id.is_some() {
        "machine-service"
    } else {
        "machine-host"
    };
    let mut ctx = context.clone();
    ctx["role"] = role.into();
    writeln!(startup, "{ctx}")?;
    drop(startup);
    cmd.args([role, instance]);
    if let Some(id) = id {
        cmd.arg(id);
    }
    let bootstrap_fd = bootstrap.as_raw_fd();
    cmd.env("CORE_CONTROL_FD", bootstrap_fd.to_string())
        .stdin(Stdio::from(OwnedFd::from(control.try_clone()?)))
        .stdout(Stdio::from(OwnedFd::from(control)));
    unsafe {
        cmd.pre_exec(move || {
            if libc::fcntl(bootstrap_fd, libc::F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    parent.set_nonblocking(true)?;
    Ok(Prepared {
        cmd,
        parent,
        _bootstrap: bootstrap,
    })
}

pub struct Launcher {
    instance: String,
    context: Value,
    factory: CommandFactory,
}

impl Launcher {
    pub(crate) fn new(n: &Namespace<'_>) -> Self {
        let context = json!({
            "protocol": 1,
            "machine": true,
            "parent": std::process::id(),
            "version": n.version,
            "target": n.target,
            "build": n.build,
            "executable": n.executable,
            "installation": n.installation,
            "argv0": n.installation,
            "hostId": n.host_id,
            "dirs": {
                "home": n.home,
                "base": n.base,
                "host": n.host,
                "run": n.run,
            },
        });
        Self {
            instance: n.instance.into(),
            context,
            factory: n.factory.clone(),
        }
    }

    pub async fn extension(&self) -> Result<(std::process::Child, UnixStream)> {
        self.extension_with_after_send(None).await
    }

    async fn extension_with_after_send(
        &self,
        after_send: Option<Box<dyn FnOnce() + Send>>,
    ) -> Result<(std::process::Child, UnixStream)> {
        let factory = self.factory.clone();
        let instance = self.instance.clone();
        let context = self.context.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::task::spawn_blocking(move || {
            if tx.is_closed() {
                return;
            }
            let res = (|| -> Result<(SpawnedChild, Socket)> {
                let Prepared {
                    mut cmd,
                    parent,
                    _bootstrap,
                } = prepare_sync(&factory, &instance, &context, None)?;
                if tx.is_closed() {
                    return Err("spawn canceled".into());
                }
                let child = SpawnedChild(Some(cmd.spawn()?));
                drop(_bootstrap);
                Ok((child, parent))
            })();
            match tx.send(res) {
                Ok(()) => {
                    if let Some(hook) = after_send {
                        hook();
                    }
                }
                Err(Ok((guard, _))) => {
                    // Receiver already dropped: reap synchronously inside this blocking thread.
                    guard.kill_and_reap_sync();
                }
                Err(Err(_)) => {}
            }
        });
        let (child, parent) = rx.await.map_err(|_| "extension spawn task aborted")??;
        // Convert socket BEFORE disarming SpawnedChild so conversion failure also cleans up.
        let stream = UnixStream::from_std(parent)?;
        Ok((child.into_inner(), stream))
    }

    pub fn extension_task(
        &self,
        cancel: Arc<AtomicBool>,
    ) -> tokio::task::JoinHandle<Result<(SpawnedChild, Socket)>> {
        let factory = self.factory.clone();
        let instance = self.instance.clone();
        let context = self.context.clone();
        tokio::task::spawn_blocking(move || {
            if cancel.load(Ordering::Acquire) {
                return Err("spawn canceled".into());
            }
            let Prepared {
                mut cmd,
                parent,
                _bootstrap,
            } = prepare_sync(&factory, &instance, &context, None)?;
            if cancel.load(Ordering::Acquire) {
                return Err("spawn canceled".into());
            }
            let child = SpawnedChild(Some(cmd.spawn()?));
            drop(_bootstrap);
            if cancel.load(Ordering::Acquire) {
                child.kill_and_reap_sync();
                return Err("spawn canceled".into());
            }
            Ok((child, parent))
        })
    }

    pub(super) async fn service(&self, id: &str) -> Result<(tokio::process::Child, UnixStream)> {
        self.service_with_after_send(id, None).await
    }

    async fn service_with_after_send(
        &self,
        id: &str,
        after_send: Option<Box<dyn FnOnce() + Send>>,
    ) -> Result<(tokio::process::Child, UnixStream)> {
        let factory = self.factory.clone();
        let instance = self.instance.clone();
        let context = self.context.clone();
        let id = id.to_owned();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let rt = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            if tx.is_closed() {
                return;
            }
            let res = (|| -> Result<(SpawnedServiceChild, Socket)> {
                let Prepared {
                    cmd,
                    parent,
                    _bootstrap,
                } = prepare_sync(&factory, &instance, &context, Some(&id))?;
                if tx.is_closed() {
                    return Err("spawn canceled".into());
                }
                let _enter = rt.enter();
                let child = SpawnedServiceChild(Some((
                    tokio::process::Command::from(cmd)
                        .kill_on_drop(true)
                        .spawn()?,
                    rt.clone(),
                )));
                drop(_bootstrap);
                Ok((child, parent))
            })();
            if tx.send(res).is_ok() {
                if let Some(hook) = after_send {
                    hook();
                }
            }
        });
        let (child, parent) = rx.await.map_err(|_| "service spawn task aborted")??;
        // Convert socket BEFORE disarming SpawnedServiceChild so conversion failure also cleans up.
        let stream = UnixStream::from_std(parent)?;
        Ok((child.into_inner(), stream))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        future::Future,
        path::PathBuf,
        sync::Mutex,
        task::{Context, Poll, Waker},
        time::Duration,
    };
    use tokio::{
        io::AsyncReadExt,
        time::{sleep, timeout, Instant},
    };

    fn launcher_with_factory(factory: CommandFactory) -> Launcher {
        let ns = Namespace {
            factory,
            build: "a".repeat(64).leak(),
            slug: "app",
            version: "1.2.3",
            target: "darwin-arm64",
            instance: "dev",
            host_id: "565c11db".into(),
            home: PathBuf::from("/tmp/test-home"),
            base: PathBuf::from("/tmp/test-home/.app-dev"),
            host: PathBuf::from("/tmp/test-home/.app-dev/hosts/565c11db"),
            run: PathBuf::from("/tmp/test-run"),
            executable: PathBuf::from("/tmp/bin/app-core"),
            installation: PathBuf::from("/tmp/bin/app"),
            record: b"",
            payload: b"",
        };
        Launcher::new(&ns)
    }

    fn test_launcher() -> Launcher {
        let factory: CommandFactory = Arc::new(|| {
            // Ubuntu's /bin/sh rejects descriptors above 9 in redirections.
            let mut cmd = Command::new("/bin/bash");
            cmd.args([
                "-c",
                "IFS= read -r -u \"$CORE_CONTROL_FD\" line && printf '%s\\n' \"$line\"",
                "--",
            ]);
            Ok(cmd)
        });
        launcher_with_factory(factory)
    }

    /// Always releases a pre_exec gate on drop so a panicking test cannot hang a child.
    struct GateGuard(Option<Socket>);
    impl GateGuard {
        fn release(&mut self) {
            if let Some(mut sock) = self.0.take() {
                let _ = sock.write_all(b"1");
            }
        }
    }
    impl Drop for GateGuard {
        fn drop(&mut self) {
            self.release();
        }
    }

    fn pre_exec_gated_factory(
        script: &'static str,
        gated: bool,
    ) -> (CommandFactory, UnixStream, GateGuard) {
        let (parent_sig, child_sig) = Socket::pair().unwrap();
        parent_sig.set_nonblocking(true).unwrap();
        let (parent_gate, child_gate) = if gated {
            let (p, c) = Socket::pair().unwrap();
            (Some(p), Some(c))
        } else {
            (None, None)
        };
        let parent_sig_fd = parent_sig.as_raw_fd();
        let parent_gate_fd = parent_gate.as_ref().map(AsRawFd::as_raw_fd);
        let child_ends = Arc::new(Mutex::new(Some((child_sig, child_gate))));
        let factory: CommandFactory = Arc::new(move || {
            let (child_sig, child_gate) = child_ends
                .lock()
                .unwrap()
                .take()
                .ok_or("pre_exec gate already consumed")?;
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", script, "--"]);
            unsafe {
                cmd.pre_exec(move || {
                    let _ = libc::close(parent_sig_fd);
                    if let Some(fd) = parent_gate_fd {
                        let _ = libc::close(fd);
                    }
                    let pid = libc::getpid().to_ne_bytes();
                    let _ = libc::write(child_sig.as_raw_fd(), pid.as_ptr().cast(), pid.len());
                    if let Some(gate) = child_gate.as_ref() {
                        let mut b = 0u8;
                        let _ = libc::read(gate.as_raw_fd(), (&mut b as *mut u8).cast(), 1);
                    }
                    Ok(())
                });
            }
            Ok(cmd)
        });
        let sig_stream = UnixStream::from_std(parent_sig).unwrap();
        (factory, sig_stream, GateGuard(parent_gate))
    }

    async fn read_pid(stream: &mut UnixStream) -> libc::pid_t {
        let mut buf = [0u8; std::mem::size_of::<libc::pid_t>()];
        timeout(Duration::from_secs(2), stream.read_exact(&mut buf))
            .await
            .unwrap()
            .unwrap();
        libc::pid_t::from_ne_bytes(buf)
    }

    async fn wait_reaped(pid: libc::pid_t) {
        timeout(Duration::from_secs(2), async {
            loop {
                let rc = unsafe { libc::kill(pid, 0) };
                if rc == -1 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                    return;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("child should be killed and reaped (ESRCH)");
    }

    #[tokio::test]
    async fn control_fd_context_carries_resolved_dirs_and_host_id() {
        let launcher = test_launcher();
        let (mut ext_child, mut ext_sock) = launcher.extension().await.unwrap();
        let mut buf = Vec::new();
        ext_sock.read_to_end(&mut buf).await.unwrap();
        assert!(ext_child.wait().unwrap().success());
        let ctx: Value = serde_json::from_slice(&buf).unwrap();
        assert_eq!(ctx["role"], "machine-host");
        assert_eq!(ctx["hostId"], "565c11db");
        assert_eq!(
            ctx["dirs"],
            json!({
                "home": "/tmp/test-home",
                "base": "/tmp/test-home/.app-dev",
                "host": "/tmp/test-home/.app-dev/hosts/565c11db",
                "run": "/tmp/test-run",
            })
        );

        let (mut svc_child, mut svc_sock) = launcher.service("chat").await.unwrap();
        buf.clear();
        svc_sock.read_to_end(&mut buf).await.unwrap();
        assert!(svc_child.wait().await.unwrap().success());
        let svc_ctx: Value = serde_json::from_slice(&buf).unwrap();
        assert_eq!(svc_ctx["role"], "machine-service");
        assert_eq!(svc_ctx["hostId"], "565c11db");
        assert_eq!(svc_ctx["dirs"], ctx["dirs"]);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn extension_spawn_does_not_block_current_thread_reactor() {
        let (factory, mut sig, mut gate) = pre_exec_gated_factory("exit 0", true);
        let launcher = launcher_with_factory(factory);
        let spawn_task = tokio::spawn(async move { launcher.extension().await });

        // Wait until the OS child is blocked inside pre_exec (holding cmd.spawn() blocked).
        let _pid = read_pid(&mut sig).await;

        // While pre_exec is still blocked, timers on the current_thread reactor must fire promptly.
        let t0 = Instant::now();
        sleep(Duration::from_millis(20)).await;
        assert!(t0.elapsed() < Duration::from_millis(150));

        gate.release();
        let (mut child, _sock) = timeout(Duration::from_secs(2), spawn_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(child.wait().unwrap().success());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn canceled_mid_spawn_reaps_child() {
        let (factory, mut sig, mut gate) = pre_exec_gated_factory("exec sleep 30", true);
        let launcher = launcher_with_factory(factory);

        let mut fut = Box::pin(launcher.extension());
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        assert!(matches!(fut.as_mut().poll(&mut cx), Poll::Pending));

        // Child is now blocked in pre_exec while cmd.spawn() is running in spawn_blocking.
        let pid = read_pid(&mut sig).await;

        // Cancel before cmd.spawn() completes, then release pre_exec.
        drop(fut);
        gate.release();

        wait_reaped(pid).await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn canceled_after_send_before_rx_poll_reaps_child() {
        let (factory, mut sig, _gate) = pre_exec_gated_factory("exec sleep 30", false);
        let launcher = launcher_with_factory(factory);
        let (sent_tx, sent_rx) = tokio::sync::oneshot::channel();

        let mut fut = Box::pin(launcher.extension_with_after_send(Some(Box::new(move || {
            let _ = sent_tx.send(());
        }))));

        // Poll once to schedule spawn_blocking and park on rx.await; NEVER poll again.
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        assert!(matches!(fut.as_mut().poll(&mut cx), Poll::Pending));

        let pid = read_pid(&mut sig).await;
        // Wait until tx.send(Ok((SpawnedChild, parent))) has definitely succeeded.
        timeout(Duration::from_secs(2), sent_rx)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(unsafe { libc::kill(pid, 0) }, 0);

        // Drop the future without polling rx.await again: SpawnedChild in the channel must reap.
        drop(fut);
        wait_reaped(pid).await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn service_spawn_does_not_block_and_post_send_cancel_reaps_child() {
        let (factory, mut sig, mut gate) = pre_exec_gated_factory("exec sleep 30", true);
        let launcher = launcher_with_factory(factory);
        let (sent_tx, sent_rx) = tokio::sync::oneshot::channel();

        let mut fut = Box::pin(launcher.service_with_after_send(
            "chat",
            Some(Box::new(move || {
                let _ = sent_tx.send(());
            })),
        ));
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        assert!(matches!(fut.as_mut().poll(&mut cx), Poll::Pending));

        let pid = read_pid(&mut sig).await;
        let t0 = Instant::now();
        sleep(Duration::from_millis(20)).await;
        assert!(t0.elapsed() < Duration::from_millis(150));

        gate.release();
        timeout(Duration::from_secs(2), sent_rx)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(unsafe { libc::kill(pid, 0) }, 0);

        drop(fut);
        wait_reaped(pid).await;
    }
}
