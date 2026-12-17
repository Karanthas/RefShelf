use std::{env, path::PathBuf, process::Command};
fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    println!("cargo:rerun-if-changed=../RefShelf.ico");
    println!("cargo:rerun-if-changed=refshelf.rc");
    let msvc = env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");
    let dir = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let out = dir.join(if msvc { "app.res" } else { "app.o" });
    let source = dir.join("refshelf.rc");
    let version = env!("CARGO_PKG_VERSION");
    let rc = include_str!("refshelf.rc")
        .replace("@VERSION@", version)
        .replace("@NUMERIC_VERSION@", &version.replace('.', ","));
    std::fs::write(&source, rc).unwrap();
    let status = if msvc {
        Command::new("rc.exe")
            .args(["/nologo", "/fo"])
            .arg(&out)
            .arg(&source)
            .status()
    } else {
        Command::new("x86_64-w64-mingw32-windres")
            .arg("-i")
            .arg(&source)
            .arg("-o")
            .arg(&out)
            .status()
    };
    assert!(
        status
            .expect("Windows SDK rc.exe or MinGW windres required")
            .success()
    );
    println!("cargo:rustc-link-arg-bins={}", out.display());
}
