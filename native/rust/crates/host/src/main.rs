mod cache;
#[cfg(unix)]
mod dial;
mod hub;
use hub_network as network;
#[cfg(unix)]
mod node;
mod paths;
mod startup;
mod storage;

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::File,
    io::{self, Read},
    path::Path,
    process,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone, Copy, Deserialize)]
struct Image<'a> {
    slug: &'a str,
    target: &'a str,
    version: &'a str,
    sha256: &'a str,
    #[serde(skip)]
    bytes: &'a [u8],
    #[cfg(unix)]
    #[serde(skip)]
    record: &'a [u8],
}

// Verification faults in the whole embedded executable. Only a few pages
// of metadata are needed while the server waits for clients. Advise away
// full file-backed pages only. The verified image stays mapped for repair.
#[cfg(unix)]
fn release_pages(bytes: &[u8]) {
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if page <= 0 {
        return;
    }
    let page = page as usize;
    let offset = bytes.as_ptr().align_offset(page);
    if offset < bytes.len() {
        let n = (bytes.len() - offset) / page * page;
        if n > 0 {
            unsafe {
                libc::madvise(
                    bytes.as_ptr().add(offset).cast_mut().cast(),
                    n,
                    libc::MADV_DONTNEED,
                );
            }
        }
    }
}

fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn digest(f: &mut File) -> io::Result<String> {
    let mut h = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

fn image() -> Result<Image<'static>> {
    let raw = include_bytes!(env!("EMBED_IMAGE")).as_slice();
    let raw = raw
        .strip_prefix(b"\x00HOST-PACK-1\n")
        .ok_or("missing host package")?;
    let i = raw
        .iter()
        .position(|&b| b == b'\n')
        .ok_or("invalid host record")?;
    let mut image: Image = serde_json::from_slice(&raw[..i])?;
    image.bytes = &raw[i + 1..];
    #[cfg(unix)]
    {
        image.record = &raw[..i];
    }
    if image.bytes.is_empty()
        || image.slug.is_empty()
        || !image
            .slug
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        || Some(image.target) != option_env!("CORE_PLATFORM")
        || Some(image.sha256) != option_env!("CORE_DIGEST")
    {
        return Err("invalid host image identity".into());
    }
    Ok(image)
}

fn service_runtime() -> io::Result<tokio::runtime::Runtime> {
    // Poll for new input between tasks. File transfers can otherwise keep
    // ready work on this reactor for an entire scheduler interval.
    tokio::runtime::Builder::new_current_thread()
        .event_interval(1)
        .enable_all()
        .build()
}

fn run() -> Result<i32> {
    let image = image()?;
    let args: Vec<_> = env::args().collect();
    let link = format!("{}-mcp", image.slug);
    let name = Path::new(&args[0])
        .file_name()
        .unwrap_or_default()
        .to_string_lossy();
    let role = if name == link || name.starts_with(&format!("{link}-")) {
        "mcp-link"
    } else {
        args.get(1)
            .filter(|s| !s.starts_with('-'))
            .map(String::as_str)
            .unwrap_or("serve")
    };
    #[cfg(unix)]
    if let Some(code) = machine_services::command(role, args.get(2..).unwrap_or_default()) {
        return Ok(code);
    }
    if role == "version" {
        println!("{} {}", image.slug, image.version);
        return Ok(0);
    }
    if role == "dial" {
        #[cfg(unix)]
        return dial::hub(image.slug, &args[2..]);
        #[cfg(windows)]
        {
            eprintln!(
                "{}",
                serde_json::json!({"error":"unsupported_platform", "message":"dial requires Linux or macOS"})
            );
            return Ok(4);
        }
    }
    #[cfg(unix)]
    if role == "node" && args.get(2).is_some_and(|s| s == "restart-host") {
        return node::restart_host(image.slug, &args[3..]);
    }
    let exe = env::current_exe()?;
    // Pure-Rust `node stop` fast path: stops the node via node.lock/node.sock
    // (and built-in termcore via Services::open/stop_offline when `--terminal-core`
    // is given) before opening the runtime cache or hashing the full image.
    // Only falls through to cache::open + Bun when a legacy herdr-core is active.
    #[cfg(unix)]
    let mut node_stop_fallback = false;
    #[cfg(unix)]
    if role == "node" && args.get(2).is_some_and(|s| s == "stop") {
        match machine_services::admin::Options::parse(&args[2..]) {
            Ok(Some(machine_services::admin::Options {
                instance,
                mode: machine_services::admin::Mode::Stop(command),
            })) => {
                if let Some(result) = node::stop(&image, &exe, instance, command)? {
                    return Ok(result);
                }
                node_stop_fallback = true;
            }
            Ok(_) => unreachable!(),
            Err(error) => {
                eprintln!("{} node: {error}", image.slug);
                return Ok(2);
            }
        }
    }
    let mut outer = File::open(if cfg!(target_os = "linux") {
        Path::new("/proc/self/exe")
    } else {
        &exe
    })?;
    #[cfg(unix)]
    if role == "node" && args.get(2).is_some_and(|s| s == "dial") {
        let build = digest(&mut outer)?;
        return dial::run(&image, &build, &outer, &exe, &args[3..]);
    }
    // The executable and the embedded payload have independent identities.
    // Check both against the same pinned image, before publishing anything.
    let (build, payload) = std::thread::scope(|scope| -> Result<_> {
        let verifying = std::thread::Builder::new().spawn_scoped(scope, || hash(image.bytes))?;
        let build = digest(&mut outer)?;
        Ok((
            build,
            verifying
                .join()
                .map_err(|_| "payload verification failed")?,
        ))
    })?;
    if payload != image.sha256 {
        return Err("embedded host digest mismatch".into());
    }
    let cache = cache::open(&image, &mut outer, &build)
        .map_err(|e| format!("preparing private host cache: {e}"))?;
    #[cfg(unix)]
    release_pages(image.bytes);
    #[cfg(unix)]
    if role == "node" && !node_stop_fallback {
        match machine_services::admin::Options::parse(&args[2..]) {
            Ok(Some(options)) => {
                if let Some(result) = node::run(&image, &cache, &exe, &build, options)? {
                    return Ok(result);
                }
            }
            Ok(None) => (),
            Err(error) => {
                eprintln!("{} node: {error}", image.slug);
                return Ok(2);
            }
        }
    }
    startup::launch(&image, &cache, &exe, &args, role, &build)
}

fn main() {
    match run() {
        Ok(status) => process::exit(status),
        Err(e) => {
            eprintln!("core: {e}");
            process::exit(1)
        }
    }
}
