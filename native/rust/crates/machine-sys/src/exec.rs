//! Replaces the calling process image via `execve(2)` with POSIX `PATH` lookup
//! and `ENOEXEC` `/bin/sh` fallback.

use crate::error::SysError;

/// Replaces the current process image with `argv` and `env`.
///
/// Follows POSIX `execvp(3)` rules:
/// - Validates `argv` and `env` before invoking `execve(2)`.
/// - When `argv[0]` contains no `'/'`, searches `PATH` (from `env`, falling
///   back to inherited `PATH`, then `"/usr/bin:/bin"`).
/// - On `ENOEXEC`, retries via `/bin/sh <file> <argv[1..]>`.
///
/// Never returns on success; always returns `Err(SysError)` on failure.
#[cfg(unix)]
pub fn exec_replace(argv: &[String], env: &[(String, String)]) -> SysError {
    use std::ffi::{CStr, CString};

    if argv.is_empty() || argv[0].is_empty() {
        return SysError::with_code(
            "ENOENT",
            "execve",
            Some(argv.first().map_or("", String::as_str)),
        );
    }
    let mut arg_cstrs = Vec::with_capacity(argv.len());
    for a in argv {
        match CString::new(a.as_str()) {
            Ok(c) => arg_cstrs.push(c),
            Err(_) => return SysError::invalid("execve", Some(&argv[0])),
        }
    }

    let mut env_cstrs = Vec::with_capacity(env.len());
    let mut env_path: Option<&str> = None;
    for (k, v) in env {
        if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
            return SysError::invalid("execve", Some(k));
        }
        if k == "PATH" {
            env_path = Some(v.as_str());
        }
        let mut entry = String::with_capacity(k.len() + 1 + v.len());
        entry.push_str(k);
        entry.push('=');
        entry.push_str(v);
        match CString::new(entry) {
            Ok(c) => env_cstrs.push(c),
            Err(_) => return SysError::invalid("execve", Some(k)),
        }
    }

    let mut arg_ptrs: Vec<*const libc::c_char> = arg_cstrs.iter().map(|s| s.as_ptr()).collect();
    arg_ptrs.push(std::ptr::null());

    let mut env_ptrs: Vec<*const libc::c_char> = env_cstrs.iter().map(|s| s.as_ptr()).collect();
    env_ptrs.push(std::ptr::null());

    let try_exec = |file: &CStr| -> i32 {
        unsafe {
            libc::execve(file.as_ptr(), arg_ptrs.as_ptr(), env_ptrs.as_ptr());
        }
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::EIO);
        if err == libc::ENOEXEC {
            let sh = c"/bin/sh";
            let mut sh_ptrs = Vec::with_capacity(arg_cstrs.len() + 2);
            sh_ptrs.push(sh.as_ptr());
            sh_ptrs.push(file.as_ptr());
            for a in arg_cstrs.iter().skip(1) {
                sh_ptrs.push(a.as_ptr());
            }
            sh_ptrs.push(std::ptr::null());
            unsafe {
                libc::execve(sh.as_ptr(), sh_ptrs.as_ptr(), env_ptrs.as_ptr());
            }
            let sh_err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            return if sh_err == libc::ENOENT { err } else { sh_err };
        }
        err
    };

    let prog = &argv[0];
    if prog.contains('/') {
        let err = try_exec(&arg_cstrs[0]);
        return SysError::from_errno(err, "execve", Some(prog));
    }

    let inherited_path;
    let path_var = match env_path {
        Some(p) => p,
        None => {
            inherited_path = std::env::var("PATH").ok();
            inherited_path.as_deref().unwrap_or("/usr/bin:/bin")
        }
    };

    let mut denied = false;
    for raw_dir in path_var.split(':') {
        let dir = if raw_dir.is_empty() { "." } else { raw_dir };
        let cand = if dir.ends_with('/') {
            format!("{dir}{prog}")
        } else {
            format!("{dir}/{prog}")
        };
        let Ok(c_cand) = CString::new(cand) else {
            continue;
        };
        let err = try_exec(&c_cand);
        if err == libc::EACCES {
            denied = true;
            continue;
        }
        if matches!(
            err,
            libc::ENOENT | libc::ENOTDIR | libc::ELOOP | libc::ENAMETOOLONG
        ) {
            continue;
        }
        return SysError::from_errno(err, "execve", Some(prog));
    }
    SysError::from_errno(
        if denied { libc::EACCES } else { libc::ENOENT },
        "execve",
        Some(prog),
    )
}

#[cfg(not(unix))]
pub fn exec_replace(argv: &[String], _env: &[(String, String)]) -> SysError {
    SysError::unsupported("execve", argv.first().map(String::as_str))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn validates_inputs_before_exec() {
        assert_eq!(exec_replace(&[], &[]).code, "ENOENT");
        assert_eq!(exec_replace(&["".into()], &[]).code, "ENOENT");
        assert_eq!(
            exec_replace(&["/bin/true".into(), "a\0b".into()], &[]).code,
            "EINVAL"
        );
        assert_eq!(
            exec_replace(&["/bin/true".into()], &[("BAD=KEY".into(), "1".into())]).code,
            "EINVAL"
        );
        assert_eq!(
            exec_replace(&["/bin/true".into()], &[("OK".into(), "a\0b".into())]).code,
            "EINVAL"
        );
        assert_eq!(
            exec_replace(&["/nonexistent/machine-sys-exec-test".into()], &[]).code,
            "ENOENT"
        );
    }
}
