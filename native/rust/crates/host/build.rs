use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=HOST_IMAGE");
    // Workspace tests compile without running Stage 1.
    let path = match env::var_os("HOST_IMAGE") {
        Some(path) => {
            let path = PathBuf::from(path);
            println!("cargo:rerun-if-changed={}", path.display());
            path
        }
        None => {
            let path = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("empty");
            fs::write(&path, []).unwrap();
            path
        }
    };
    println!("cargo:rustc-env=EMBED_IMAGE={}", path.display());
}
