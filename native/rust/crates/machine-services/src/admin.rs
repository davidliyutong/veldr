//! A stop operates on the same private namespace as a serving node. Fence
//! a concurrent takeover before inspecting any of its independent services.
use crate::{Namespace, Result, Services};
use machine_sys::service::lock_file;
use std::{fs::TryLockError, path::Path, time::Duration};
use tokio::time::{sleep, timeout};

pub enum Mode {
    Serve { takeover: bool },
    Stop(Stop),
}

pub struct Stop {
    terminals: bool,
}

pub struct Options<'a> {
    pub instance: &'a str,
    pub mode: Mode,
}

impl<'a> Options<'a> {
    pub fn parse(args: &'a [String]) -> Result<Option<Self>> {
        let (mut mode, args) = match args.split_first() {
            Some((op, rest)) if op == "stop" => (Mode::Stop(Stop { terminals: false }), rest),
            Some((op, _)) if !op.starts_with('-') => return Ok(None),
            _ => (Mode::Serve { takeover: false }, args),
        };
        let mut instance = None;
        let mut it = args.iter();
        while let Some(arg) = it.next() {
            match (arg.as_str(), &mut mode) {
                ("--takeover", Mode::Serve { takeover }) => *takeover = true,
                ("--terminal-core", Mode::Stop(stop)) => stop.terminals = true,
                ("--instance", _) if instance.is_none() => {
                    instance = Some(it.next().ok_or("missing instance")?.as_str())
                }
                (flag, _) if flag.starts_with("--instance=") && instance.is_none() => {
                    instance = Some(&flag[11..])
                }
                _ => return Err(format!("unknown node option: {arg}").into()),
            }
        }
        Ok(Some(Self {
            instance: instance.unwrap_or(""),
            mode,
        }))
    }
}

impl Stop {
    pub async fn run(
        self,
        n: Namespace<'_>,
        request: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<Option<i32>> {
        let lock = lock_file(&n.run.join("node.lock"))?;
        let count = match lock.try_lock() {
            Ok(()) => 0,
            Err(TryLockError::WouldBlock) => {
                request(&n.run.join("node.sock"))?;
                timeout(Duration::from_secs(15), async {
                    loop {
                        match lock.try_lock() {
                            Ok(()) => return Ok::<_, std::io::Error>(()),
                            Err(TryLockError::WouldBlock) => sleep(Duration::from_millis(25)).await,
                            Err(e) => return Err(e.into()),
                        }
                    }
                })
                .await??;
                1
            }
            Err(e) => return Err(e.into()),
        };
        println!("stopped {count} node(s)");
        if self.terminals {
            // The temporary herdr-core adapter also carries over its layout.
            // Releasing this lock lets that adapter take the offline locks.
            match Services::open(n)?.terminal.stop_offline().await? {
                None => return Ok(None),
                Some(true) => println!("stopped the terminal core"),
                Some(false) => (),
            }
        }
        Ok(Some(0))
    }
}
