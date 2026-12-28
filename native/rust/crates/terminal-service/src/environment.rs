//! One-use terminal launch environments. No secret is put in the command
//! line, a persistent terminal record or a plugin process.
use machine_sys::service::{Identity, PublishedSocket};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env,
    io::{self, BufRead, Write},
    os::unix::{net::UnixStream as Socket, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    task::JoinSet,
    time::timeout,
};
use zeroize::{Zeroize, Zeroizing};

const TTL: Duration = Duration::from_secs(30);
const IO: Duration = Duration::from_secs(5);
pub const MAX: usize = 1 << 20;

#[derive(Deserialize, Serialize)]
struct Launch {
    env: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    argv: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    line: Option<String>,
}
impl Drop for Launch {
    fn drop(&mut self) {
        for value in self.env.values_mut() {
            value.zeroize();
        }
        self.line.zeroize();
        self.argv.zeroize();
    }
}
impl Launch {
    fn valid(&self) -> bool {
        self.env.iter().all(|(key, value)| {
            !key.is_empty() && !key.contains(['=', '\0']) && !value.contains('\0')
        }) && self
            .argv
            .first()
            .is_none_or(|p| !p.is_empty() && self.line.is_none())
            && self.argv.iter().all(|arg| !arg.contains('\0'))
            && self.line.as_ref().is_none_or(|line| !line.contains('\0'))
    }
}

#[derive(Deserialize)]
struct Token {
    token: String,
}

#[derive(Deserialize, Serialize)]
struct Delivery {
    ok: bool,
    #[serde(flatten)]
    launch: Launch,
}
#[derive(Deserialize)]
struct Inline<T> {
    params: T,
}

fn decode<T: serde::de::DeserializeOwned>(
    header: &[u8],
    body: Option<&[u8]>,
) -> serde_json::Result<T> {
    if let Some(bytes) = body {
        serde_json::from_slice(bytes)
    } else {
        serde_json::from_slice::<Inline<T>>(header).map(|r| r.params)
    }
}

#[derive(Default)]
struct State {
    pending: HashMap<String, (Instant, Launch)>,
    listener: Option<PublishedSocket>,
}
#[derive(Default, Clone)]
pub struct Environments(Arc<Mutex<State>>);

impl Environments {
    pub fn publish(&self, run: &Path) -> io::Result<tokio::task::JoinHandle<()>> {
        let (mut lease, socket) = PublishedSocket::stage(run)?;
        let listener = UnixListener::from_std(socket)?;
        lease.publish("env.sock")?;
        self.0.lock().unwrap().listener = Some(lease);
        let env = self.clone();
        Ok(tokio::spawn(async move {
            let mut jobs = JoinSet::new();
            let mut reap = tokio::time::interval(Duration::from_secs(1));
            loop {
                tokio::select! {
                    _=reap.tick()=>env.0.lock().unwrap().pending.retain(|_,(until,_)|*until>Instant::now()),
                    Some(_)=jobs.join_next(),if !jobs.is_empty()=>{},
                    result=listener.accept(),if jobs.len()<32=>{
                        let Ok((socket,_))=result else{tokio::time::sleep(Duration::from_secs(1)).await;continue;};
                        let env=env.clone();
                        jobs.spawn(async move {let _=timeout(IO,env.take(socket)).await;});
                    }
                }
            }
        }))
    }

    pub fn retire(&self) {
        *self.0.lock().unwrap() = State::default();
    }

    async fn take(&self, socket: UnixStream) -> io::Result<()> {
        Identity::peer(&socket)?;
        let mut input = BufReader::new(socket);
        let mut raw = Zeroizing::new(Vec::new());
        (&mut input).take(256).read_until(b'\n', &mut raw).await?;
        let request = serde_json::from_slice::<Token>(&raw)
            .ok()
            .filter(|r| r.token.len() == 48);
        let Some((_, launch)) = request
            .and_then(|r| self.0.lock().unwrap().pending.remove(&r.token))
            .filter(|(until, _)| *until > Instant::now())
        else {
            return input.write_all(b"{\"ok\":false}\n").await;
        };
        let mut reply = Zeroizing::new(serde_json::to_vec(&Delivery { ok: true, launch })?);
        reply.push(b'\n');
        input.write_all(&reply).await
    }

    pub fn handle(&self, exe: &Path, action: &str, header: &[u8], body: Option<&[u8]>) -> Value {
        if action == "drop" {
            if let Ok(request) = decode::<Token>(header, body) {
                self.0.lock().unwrap().pending.remove(&request.token);
            }
            return json!({"ok":true});
        }
        let Some(launch) = decode::<Launch>(header, body)
            .ok()
            .filter(|l| action == "stage" && l.valid())
        else {
            return json!({"ok":false,"code":"bad_params","error":"invalid term.env stage params"});
        };
        let mut bytes = [0; 24];
        let mut state = self.0.lock().unwrap();
        if !state
            .listener
            .as_ref()
            .is_some_and(PublishedSocket::current)
            || getrandom::fill(&mut bytes).is_err()
        {
            return json!({"ok":false,"code":"unavailable","error":"term-env unavailable"});
        }
        let now = Instant::now();
        state.pending.retain(|_, (until, _)| *until > now);
        if state.pending.len() >= 256 {
            return json!({"ok":false,"code":"busy","error":"too many pending launches"});
        }
        let token = hex::encode(bytes);
        let mut argv = vec![
            exe.to_string_lossy().into_owned(),
            "term-env".to_owned(),
            token.clone(),
        ];
        argv.extend(launch.argv.iter().cloned());
        state.pending.insert(token.clone(), (now + TTL, launch));
        json!({"ok":true,"termenv":{"token":token,"launch":argv}})
    }
}

fn fetch(path: PathBuf, token: &str) -> io::Result<Delivery> {
    let mut socket = Socket::connect(path)?;
    socket.set_read_timeout(Some(IO))?;
    socket.set_write_timeout(Some(IO))?;
    Identity::peer(&socket)?;
    writeln!(socket, "{}", json!({"token": token}))?;
    let mut bytes = Zeroizing::new(Vec::new());
    let input = io::BufReader::new(socket);
    io::Read::take(input, MAX as u64 + 1).read_until(b'\n', &mut bytes)?;
    if bytes.last() != Some(&b'\n') {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(serde_json::from_slice(&bytes)?)
}

pub fn exec(token: &str, default_shell: impl FnOnce() -> Vec<String>) -> i32 {
    if token.len() != 48
        || !token
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        eprintln!("term-env: invalid token");
        return 2;
    }
    let Some(path) = env::var_os("HC_TERMINAL_SOCKET")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
    else {
        eprintln!("term-env: missing HC_TERMINAL_SOCKET");
        return 126;
    };
    let Ok(launch) = fetch(path.with_file_name("env.sock"), token).and_then(|reply| {
        if reply.ok && reply.launch.valid() {
            Ok(reply.launch)
        } else {
            Err(io::ErrorKind::InvalidData.into())
        }
    }) else {
        eprintln!("term-env: terminal environment expired or unavailable");
        return 126;
    };
    let mut child = if let Some(line) = &launch.line {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(line);
        cmd
    } else {
        let argv = if launch.argv.is_empty() {
            default_shell()
        } else {
            launch.argv.clone()
        };
        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..]);
        cmd
    };
    let err = child
        .envs(&launch.env)
        .env_remove("HC_SESSION")
        .env_remove("HC_SOCKET")
        .exec();
    eprintln!("term-env: {err}");
    if err.kind() == io::ErrorKind::NotFound {
        127
    } else {
        126
    }
}
