// Keep the runtime address identical to shared/host/{hostid,hostdirs}.ts.
// In particular, resolving HOME itself must work before the instance exists.
use crate::{hash, Result};
use std::{
    env,
    path::{Component, Path, PathBuf},
};

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            Component::Normal(part) => out.push(part),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        out
    }
}

pub fn home() -> Result<PathBuf> {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = PathBuf::from(env::var_os(name).ok_or(format!("missing {name}"))?);
    if !home.is_absolute() {
        return Err(format!("{name} must be absolute").into());
    }
    Ok(normalize_lexical(&home))
}

fn trim_binary_id(bytes: &[u8]) -> &[u8] {
    let is_space = |b: &u8| *b == b' ' || (0x09..=0x0d).contains(b);
    let start = bytes
        .iter()
        .position(|b| !is_space(b))
        .unwrap_or(bytes.len());
    let end = bytes[start..]
        .iter()
        .rposition(|b| !is_space(b))
        .map_or(start, |i| start + i + 1);
    &bytes[start..end]
}

fn trim_id(bytes: &[u8]) -> Option<&[u8]> {
    let trimmed = std::str::from_utf8(bytes)
        .map(|s| s.trim().as_bytes())
        .unwrap_or_else(|_| trim_binary_id(bytes));
    (!trimmed.is_empty()).then_some(trimmed)
}

#[cfg(any(target_os = "linux", test))]
fn parse_machine_id_bytes(bytes: &[u8]) -> Option<Vec<u8>> {
    let id = trim_id(bytes)?;
    (id.len() <= 256).then(|| id.to_vec())
}

#[cfg(target_os = "linux")]
fn machine_id() -> Option<Vec<u8>> {
    ["/etc/machine-id", "/var/lib/dbus/machine-id", "/etc/hostid"]
        .iter()
        .find_map(|file| parse_machine_id_bytes(&std::fs::read(file).ok()?))
}

#[cfg(any(target_os = "macos", windows, test))]
fn run_command_stdout(
    mut cmd: std::process::Command,
    timeout: std::time::Duration,
) -> Option<String> {
    use std::{
        io::Read,
        process::Stdio,
        time::{Duration, Instant},
    };
    let mut child = cmd
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        buf
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait().ok()? {
            Some(status) => break status,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return None;
            }
            None => std::thread::sleep(Duration::from_millis(3)),
        }
    };
    let output = reader.join().ok()?;
    if !status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output).into_owned())
}

#[cfg(any(target_os = "macos", test))]
fn parse_ioreg_uuid(out: &str) -> Option<String> {
    out.lines().find_map(|line| {
        let (name, value) = line.split_once('=')?;
        if name.trim() != "\"IOPlatformUUID\"" {
            return None;
        }
        let uuid = value.trim().trim_matches('"').trim();
        (!uuid.is_empty()).then(|| uuid.to_owned())
    })
}

#[cfg(target_os = "macos")]
fn machine_id() -> Option<Vec<u8>> {
    use std::{process::Command, time::Duration};
    let mut cmd = Command::new("/usr/sbin/ioreg");
    cmd.args(["-rd1", "-c", "IOPlatformExpertDevice"]);
    let out = run_command_stdout(cmd, Duration::from_secs(5))?;
    parse_ioreg_uuid(&out).map(String::into_bytes)
}

#[cfg(any(windows, test))]
fn parse_reg_query_value(out: &str, name: &str) -> Option<String> {
    for line in out.lines() {
        if !line.chars().next().is_some_and(char::is_whitespace) {
            continue;
        }
        let rest = line.trim_start();
        let Some(key_end) = rest.find(char::is_whitespace) else {
            continue;
        };
        let key = &rest[..key_end];
        let rest = rest[key_end..].trim_start();
        let Some(kind_end) = rest.find(char::is_whitespace) else {
            continue;
        };
        let kind = &rest[..kind_end];
        if kind != "REG_SZ" && kind != "REG_EXPAND_SZ" {
            continue;
        }
        if key.eq_ignore_ascii_case(name) {
            let value = rest[kind_end..].trim();
            return (!value.is_empty()).then(|| value.to_owned());
        }
    }
    None
}

#[cfg(windows)]
fn machine_id() -> Option<Vec<u8>> {
    use std::{os::windows::process::CommandExt, process::Command, time::Duration};
    let reg = PathBuf::from(env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
        .join("System32")
        .join("reg.exe");
    let mut cmd = Command::new(reg);
    cmd.args([
        "query",
        r"HKLM\SOFTWARE\Microsoft\Cryptography",
        "/v",
        "MachineGuid",
        "/reg:64",
    ])
    .creation_flags(0x08000000); // CREATE_NO_WINDOW
    let out = run_command_stdout(cmd, Duration::from_secs(5))?;
    parse_reg_query_value(&out, "MachineGuid").map(String::into_bytes)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn machine_id() -> Option<Vec<u8>> {
    None
}

fn identity() -> Option<&'static [u8]> {
    static ID: std::sync::OnceLock<Option<Vec<u8>>> = std::sync::OnceLock::new();
    ID.get_or_init(|| machine_id().and_then(|id| trim_id(&id).map(|b| b.to_vec())))
        .as_deref()
}

fn sanitize_hostname(text: &str) -> String {
    let name: String = text
        .trim()
        .chars()
        .take(128)
        .map(|c| match c {
            'İ' => 'i',
            'K' => 'k',
            '_' | '.' | '-' => c,
            c if c.is_ascii_alphanumeric() => c.to_ascii_lowercase(),
            _ => '_',
        })
        .collect();
    let name = name.trim_matches('.');
    if name.is_empty() {
        "localhost".into()
    } else {
        name.into()
    }
}

#[cfg(unix)]
fn raw_hostname() -> String {
    let mut buf = [0u8; 256];
    unsafe {
        libc::gethostname(buf.as_mut_ptr().cast(), buf.len());
    }
    String::from_utf8_lossy(buf.split(|b| *b == 0).next().unwrap()).into_owned()
}

#[cfg(windows)]
fn raw_hostname() -> String {
    env::var("COMPUTERNAME").unwrap_or_default()
}

fn host_id_of(raw_host: &str, id: Option<&[u8]>) -> String {
    if let Some(id) = id.and_then(trim_id) {
        return hash(&[b"host id\0".as_slice(), id].concat())[..8].into();
    }
    let name = sanitize_hostname(raw_host);
    if name.len() <= 24 {
        name
    } else {
        hash(format!("host name\0{name}").as_bytes())[..8].into()
    }
}

pub fn host_id() -> String {
    host_id_of(&raw_hostname(), identity())
}

#[cfg(unix)]
fn store_host_suffix(id: &[u8]) -> String {
    format!(
        "-{}",
        &hash(&[b"store host\0".as_slice(), id].concat())[..8]
    )
}

pub fn base(slug: &str, instance: &str) -> Result<PathBuf> {
    if !valid(instance) {
        return Err("invalid instance".into());
    }
    Ok(home()?.join(if instance.is_empty() {
        format!(".{slug}")
    } else {
        format!(".{slug}-{instance}")
    }))
}

#[cfg(unix)]
fn select_host_dir(root: &Path, id: Option<&[u8]>, raw_host: &str) -> Result<PathBuf> {
    use std::{fs, time::SystemTime};
    let mut selected = root.join(sanitize_hostname(raw_host));
    if let Some(id) = id.and_then(trim_id) {
        let key = host_id_of(raw_host, Some(id));
        let suffix = store_host_suffix(id);
        selected = root.join(&key);
        let mut most_recent: Option<u128> = None;
        for entry in fs::read_dir(root)?.take(4096) {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if name != key
                && !(name.len() > suffix.len()
                    && name.len() <= 137
                    && !name.starts_with('.')
                    && name.ends_with(&suffix)
                    && name.bytes().all(|c| {
                        c.is_ascii_lowercase() || c.is_ascii_digit() || b"_.-".contains(&c)
                    }))
            {
                continue;
            }
            let path = entry.path();
            let written = [path.clone(), path.join("node.log")]
                .iter()
                .filter_map(|p| {
                    p.symlink_metadata()
                        .ok()?
                        .modified()
                        .ok()?
                        .duration_since(SystemTime::UNIX_EPOCH)
                        .ok()
                        .map(|d| d.as_millis())
                })
                .max()
                .unwrap_or(0);
            if most_recent
                .is_none_or(|stamp| written > stamp || (written == stamp && path < selected))
            {
                selected = path;
                most_recent = Some(written);
            }
        }
    }
    Ok(selected)
}

// The id stays stable across hostname changes. An older entry with the
// same machine-id suffix may still contain live sockets and logs.
#[cfg(unix)]
pub fn host_dir(slug: &str, instance: &str) -> Result<PathBuf> {
    use std::{
        fs,
        os::unix::fs::{DirBuilderExt, MetadataExt},
    };
    let dir = base(slug, instance)?;
    let root = dir.join("hosts");
    let ensure = |p: &Path| -> Result<()> {
        if let Err(e) = fs::DirBuilder::new().mode(0o700).create(p) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(e.into());
            }
        }
        let m = p.symlink_metadata()?;
        if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o022 != 0 {
            return Err(format!("unsafe directory {}", p.display()).into());
        }
        Ok(())
    };
    ensure(&dir)?;
    ensure(&root)?;
    let selected = select_host_dir(&root, identity(), &raw_hostname())?;
    ensure(&selected)?;
    Ok(selected)
}

#[cfg(unix)]
const SOCKET_NAME_BYTES: usize = 11; // longest final socket name: bridge.sock
#[cfg(unix)]
const UNIX_PATH_BYTES: usize = if cfg!(target_os = "macos") { 103 } else { 107 };

#[cfg(unix)]
fn run_in(
    home: &Path,
    slug: &str,
    instance: &str,
    runtime_root: &Path,
    uid: u32,
    id: &str,
) -> Result<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    if !valid(instance) {
        return Err("invalid instance".into());
    }
    let home = normalize_lexical(home);
    let data_dir = if instance.is_empty() {
        format!(".{slug}")
    } else {
        format!(".{slug}-{instance}")
    };
    let base = home.join(&data_dir);
    let real = home.canonicalize().unwrap_or(home).join(&data_dir);
    let digest = hash(real.as_os_str().as_encoded_bytes());
    let runtime = runtime_root.join(uid.to_string());
    let dir = if runtime
        .symlink_metadata()
        .is_ok_and(|m| m.is_dir() && m.uid() == uid && m.mode() & 0o077 == 0)
    {
        runtime.join(format!("{}-{}", &data_dir[1..], &digest[..8]))
    } else {
        base.join(format!("run-{id}"))
    };
    if dir.as_os_str().len() + 1 + SOCKET_NAME_BYTES > UNIX_PATH_BYTES {
        return Ok(PathBuf::from(format!(
            "/tmp/.{slug}-{uid}-{id}-{}",
            &digest[..20]
        )));
    }
    Ok(dir)
}

#[cfg(unix)]
pub fn run(slug: &str, instance: &str) -> Result<PathBuf> {
    let home = home()?;
    let uid = unsafe { libc::geteuid() };
    run_in(
        &home,
        slug,
        instance,
        Path::new("/run/user"),
        uid,
        &host_id(),
    )
}

pub fn valid(instance: &str) -> bool {
    instance.len() <= 32
        && instance
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_id_and_hostname_match_ts_vectors() {
        // Fixed vectors from backend/shared/host/hostid.test.ts
        assert_eq!(host_id_of("node01", Some(b" id-1\n")), "565c11db");
        assert_eq!(
            host_id_of("mac", Some(b"id-1")),
            host_id_of("MacBook-Pro.local", Some(b"id-1"))
        );
        assert_eq!(host_id_of("Node01", None), "node01");
        assert_eq!(host_id_of(&"x".repeat(30), None), "e9359ab8");
        assert_eq!(host_id_of("node01", Some(b"   ")), "node01");
        // Windows MachineGuid vector (exact parity with backend/shared/host/hostid.test.ts)
        let guid = "0b6e2f4a-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
        assert_eq!(host_id_of("WIN-BOX", Some(guid.as_bytes())), "8a492348");
        #[cfg(unix)]
        {
            assert_eq!(store_host_suffix(b"id-1"), "-2024ba5b");
            assert_eq!(store_host_suffix(&[0xff, 0x00, 0x7f, 0xc3]), "-aeb3881b");
        }
        let cases = [
            ("node01.cluster.example.org", "node01.cluster.example.org"),
            ("MacBook-Pro.local", "macbook-pro.local"),
            ("  ", "localhost"),
            ("", "localhost"),
            (".local", "local"),
            ("a/b\\c:d e", "a_b_c_d_e"),
            ("..", "localhost"),
            ("büro", "b_ro"),
            ("x.", "x"),
            ("İSTANBUL", "istanbul"),
            ("KELVIN", "kelvin"),
            ("\u{feff}a\u{00a0}", "_a"),
            ("🙂x", "_x"),
        ];
        for (input, expected) in cases {
            assert_eq!(sanitize_hostname(input), expected, "input={input:?}");
        }
        assert_eq!(sanitize_hostname(&"x".repeat(200)), "x".repeat(128));
    }

    #[test]
    fn machine_id_trimming_matches_ts_including_vertical_tab() {
        assert_eq!(
            parse_machine_id_bytes(&[0x0b, 0x0a, 0xff, 0x01, 0x0b, 0x20]),
            Some(vec![0xff, 0x01])
        );
        assert_eq!(parse_machine_id_bytes(b" \t\x0b\x0c\r\n "), None);
        assert_eq!(parse_machine_id_bytes(&vec![b'x'; 257]), None);
        assert_eq!(
            parse_machine_id_bytes(&vec![b'x'; 256]).map(|v| v.len()),
            Some(256)
        );
        assert_eq!(
            parse_machine_id_bytes("\u{0085}abc\u{00a0}".as_bytes()),
            Some(b"abc".to_vec())
        );
        // U+FEFF is NOT White_Space and must remain intact.
        assert_eq!(
            parse_machine_id_bytes("\u{feff}abc".as_bytes()),
            Some("\u{feff}abc".as_bytes().to_vec())
        );
    }

    #[test]
    fn parsers_match_ioreg_and_reg_query_outputs() {
        let ioreg = "+-o J316sAP <class IOPlatformExpertDevice>\n  \"IOPlatformUUID\" = \"AB77F40E-2F67-5607-B4F1-6D5E54732E35\"\n";
        assert_eq!(
            parse_ioreg_uuid(ioreg).as_deref(),
            Some("AB77F40E-2F67-5607-B4F1-6D5E54732E35")
        );
        assert_eq!(parse_ioreg_uuid("nothing"), None);
        // Non-UTF-8 bytes in unrelated properties must still allow lossy parsing.
        let mut raw = b"  \"raw\" = \"\xff\xfe\"\n".to_vec();
        raw.extend_from_slice(ioreg.as_bytes());
        assert_eq!(
            parse_ioreg_uuid(&String::from_utf8_lossy(&raw)).as_deref(),
            Some("AB77F40E-2F67-5607-B4F1-6D5E54732E35")
        );

        let reg = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    0b6e2f4a-1c3d-4e5f-8a9b-0c1d2e3f4a5b\r\n\r\n";
        assert_eq!(
            parse_reg_query_value(reg, "MachineGuid").as_deref(),
            Some("0b6e2f4a-1c3d-4e5f-8a9b-0c1d2e3f4a5b")
        );
        assert_eq!(
            parse_reg_query_value(
                "    machineguid    REG_EXPAND_SZ    abc-123  \r\n",
                "MachineGuid"
            )
            .as_deref(),
            Some("abc-123")
        );
        assert_eq!(
            parse_reg_query_value(
                "ERROR: The system was unable to find the specified registry key or value.\r\n",
                "MachineGuid"
            ),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn command_stdout_drains_large_output_without_deadlock_and_respects_timeout() {
        use std::{process::Command, time::Duration};
        // >128 KiB exceeds typical OS pipe buffers (16-64 KiB).
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "head -c 200000 /dev/zero | tr '\\0' 'a'"]);
        let out = run_command_stdout(cmd, Duration::from_secs(5)).expect("large stdout");
        assert_eq!(out.len(), 200_000);

        let mut slow = Command::new("/bin/sh");
        slow.args(["-c", "sleep 5"]);
        assert_eq!(run_command_stdout(slow, Duration::from_millis(80)), None);
    }

    #[cfg(unix)]
    #[test]
    fn normalize_lexical_and_run_in_align_with_ts_hostdirs() {
        use std::{
            fs,
            os::unix::fs::{symlink, PermissionsExt},
            time::{SystemTime, UNIX_EPOCH},
        };
        assert_eq!(
            normalize_lexical(Path::new("/tmp/foo//bar/./baz/../qux/")),
            PathBuf::from("/tmp/foo/bar/qux")
        );
        assert_eq!(normalize_lexical(Path::new("/..")), PathBuf::from("/"));

        let tmp = PathBuf::from(format!(
            "/tmp/pr-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
                % 1_000_000
        ));
        fs::create_dir_all(&tmp).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(tmp.clone());

        let uid = unsafe { libc::geteuid() };
        let rt_root = tmp.join("rt");
        let missing_home = tmp.join("missing");
        let dirty_home = PathBuf::from(format!("{}//./missing/", tmp.display()));
        // Unnormalized non-existent home yields the exact same run dir as normalized home.
        assert_eq!(
            run_in(&missing_home, "app", "dev", &rt_root, uid, "565c11db").unwrap(),
            run_in(&dirty_home, "app", "dev", &rt_root, uid, "565c11db").unwrap()
        );

        // /run/user/<uid> ignored when mode is 0o755, accepted when 0o700.
        let rt_user = rt_root.join(uid.to_string());
        fs::create_dir_all(&rt_user).unwrap();
        fs::set_permissions(&rt_user, fs::Permissions::from_mode(0o755)).unwrap();
        let home = tmp.join("home");
        fs::create_dir_all(&home).unwrap();
        let without_rt = run_in(&home, "app", "dev", &rt_root, uid, "565c11db").unwrap();
        assert_eq!(without_rt, home.join(".app-dev").join("run-565c11db"));

        fs::set_permissions(&rt_user, fs::Permissions::from_mode(0o700)).unwrap();
        let with_rt = run_in(&home, "app", "dev", &rt_root, uid, "565c11db").unwrap();
        assert_eq!(with_rt.parent(), Some(rt_user.as_path()));
        let link = tmp.join("home-link");
        symlink(&home, &link).unwrap();
        assert_eq!(
            run_in(&link, "app", "dev", &rt_root, uid, "565c11db").unwrap(),
            with_rt
        );

        // Long path falls back to /tmp/.<slug>-<uid>-<id>-<digest20>.
        let long_home = tmp.join("a".repeat(120));
        let fallback = run_in(
            &long_home,
            "app",
            "dev",
            &tmp.join("no-rt"),
            uid,
            "565c11db",
        )
        .unwrap();
        assert_eq!(fallback.parent(), Some(Path::new("/tmp")));
        assert!(fallback.as_os_str().len() + 1 + SOCKET_NAME_BYTES <= UNIX_PATH_BYTES);
    }

    #[cfg(unix)]
    #[test]
    fn select_host_dir_truncates_mtime_to_whole_milliseconds() {
        use std::{
            fs,
            time::{Duration, SystemTime, UNIX_EPOCH},
        };
        let root = env::temp_dir().join(format!(
            "paths-hostdir-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(root.clone());

        let id = b"id-1";
        let suffix = store_host_suffix(id);
        let a = root.join(format!("alpha{suffix}"));
        let b = root.join(format!("beta{suffix}"));
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();

        // Within the same whole millisecond, sub-ms nanoseconds must tie-break by name (alpha < beta).
        let base_ms = UNIX_EPOCH + Duration::from_millis(1_700_000_000_123);
        fs::File::open(&a)
            .unwrap()
            .set_modified(base_ms + Duration::from_nanos(100_000))
            .unwrap();
        fs::File::open(&b)
            .unwrap()
            .set_modified(base_ms + Duration::from_nanos(900_000))
            .unwrap();
        assert_eq!(select_host_dir(&root, Some(id), "other").unwrap(), a);

        // A strictly newer whole millisecond on beta/node.log wins over alpha.
        let log = b.join("node.log");
        let f = fs::File::create(&log).unwrap();
        f.set_modified(base_ms + Duration::from_millis(2)).unwrap();
        assert_eq!(select_host_dir(&root, Some(id), "other").unwrap(), b);
    }
}
