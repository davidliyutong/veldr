fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    // On windows-gnu, `napi-sys` resolves all Node-API symbols dynamically from
    // the host process (`GetModuleHandleW(NULL)` + `GetProcAddress`) via its
    // `dyn-symbols` feature, so the DLL works under `bun.exe`, `node.exe`, and
    // `electron.exe` without linking against `libnode.dll` or `node.exe`.
    // `napi_build::setup()` still tries to require `libnode.dll` on windows-gnu,
    // so skip it for that target.
    if target_os == "windows" && target_env == "gnu" {
        return;
    }
    napi_build::setup();
}
