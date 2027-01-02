//! Local child pipes for SSH and the local machine dialer. Their protocol
//! streams have a single owner. Only bounded diagnostics cross into the host.
use std::{
    collections::HashMap,
    io,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    process::{Child, ChildStderr, ChildStdin, ChildStdout, Command},
    sync::{mpsc, watch},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const TAIL: usize = 4096;

pub struct Options {
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
    pub grace: Duration,
}

pub struct Pipes {
    pub input: ChildStdout,
    pub output: ChildStdin,
}

pub struct Running {
    pub pid: u32,
    stopped: CancellationToken,
    tail: Arc<Mutex<Vec<u8>>>,
    status: watch::Receiver<Option<i32>>,
    lines: tokio::sync::Mutex<mpsc::Receiver<String>>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.stop();
    }
}

async fn diagnostics(
    mut stderr: ChildStderr,
    lines: mpsc::Sender<String>,
    tail: Arc<Mutex<Vec<u8>>>,
) {
    let mut bytes = [0; TAIL];
    let mut line = Vec::new();
    while let Ok(n) = stderr.read(&mut bytes).await {
        if n == 0 {
            break;
        }
        {
            let mut text = tail.lock().unwrap();
            let discard = (text.len() + n).saturating_sub(TAIL);
            text.drain(..discard);
            text.extend_from_slice(&bytes[..n]);
        }
        for &b in &bytes[..n] {
            if b == b'\n' || line.len() == TAIL {
                if !line.is_empty() {
                    let _ = lines.try_send(String::from_utf8_lossy(&line).trim_end().to_string());
                }
                line.clear();
            }
            if b != b'\n' {
                line.push(b);
            }
        }
    }
    if !line.is_empty() {
        let _ = lines.try_send(String::from_utf8_lossy(&line).trim_end().to_string());
    }
}

async fn wait(mut child: Child, stop: CancellationToken, grace: Duration) -> i32 {
    let status = tokio::select! {
        result=child.wait()=>result,
        _=stop.cancelled()=>{
            // The process is our unreaped child. Never signal a process
            // obtained from an id file or a previous generation.
            #[cfg(unix)]
            if let Some(pid)=child.id() { unsafe{libc::kill(pid as i32,libc::SIGINT);}}
            match timeout(grace, child.wait()).await {
                Ok(status)=> status,
                Err(_)=> { let _=child.start_kill(); child.wait().await }
            }
        }
    };
    status.ok().and_then(|s| s.code()).unwrap_or(-1)
}

pub fn spawn(opts: Options) -> io::Result<(Pipes, Running)> {
    let mut cmd = Command::new(opts.executable);
    cmd.args(opts.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = opts.cwd {
        cmd.current_dir(dir);
    }
    if let Some(env) = opts.env {
        cmd.env_clear().envs(env);
    }
    // Electron and its libraries can open sockets without FD_CLOEXEC.
    // These children only own their three pipes. Mark the rest in the
    // forked child, preserving Rust's exec error pipe until exec succeeds.
    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            close_fds::set_fds_cloexec(3, &[]);
            Ok(())
        });
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd.spawn()?;
    let pid = child.id().expect("spawned child");
    let pipes = Pipes {
        input: child.stdout.take().unwrap(),
        output: child.stdin.take().unwrap(),
    };
    let stderr = child.stderr.take().unwrap();
    let (lines, received) = mpsc::channel(64);
    let (ended, status) = watch::channel(None);
    let tail = Arc::new(Mutex::new(Vec::new()));
    let stopped = CancellationToken::new();
    let stop = stopped.clone();
    let reader = tokio::spawn(diagnostics(stderr, lines, tail.clone()));
    tokio::spawn(async move {
        let code = wait(child, stop, opts.grace).await;
        let mut reader = reader;
        if timeout(Duration::from_millis(200), &mut reader)
            .await
            .is_err()
        {
            reader.abort();
        }
        ended.send_replace(Some(code));
    });
    Ok((
        pipes,
        Running {
            pid,
            stopped,
            tail,
            status,
            lines: tokio::sync::Mutex::new(received),
        },
    ))
}

impl Running {
    pub fn stop(&self) {
        self.stopped.cancel();
    }
    pub fn stderr_tail(&self) -> String {
        String::from_utf8_lossy(&self.tail.lock().unwrap())
            .trim()
            .to_string()
    }
    pub async fn diagnostic(&self) -> Option<String> {
        self.lines.lock().await.recv().await
    }
    pub async fn exited(&self) -> i32 {
        let mut status = self.status.clone();
        loop {
            if let Some(code) = *status.borrow() {
                return code;
            }
            if status.changed().await.is_err() {
                return -1;
            }
        }
    }
}
