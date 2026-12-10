extern crate napi_build;

fn main() {
    static_vcruntime::metabuild();
    napi_build::setup();
    generate_daemon_types();

    // napi-build exports emnapi v2's `emnapi_{create,delete}_env`, which emnapi 1.x lacks.
    // rustc stopped passing this to wasm-ld in 1.97; restore it so the missing exports are skipped.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("wasi") {
        println!("cargo:rustc-link-arg=--allow-undefined");
    }

    // Embed Windows resource metadata to establish binary legitimacy
    // and reduce false positive detections from security software
    #[cfg(windows)]
    {
        let mut res = winres::WindowsResource::new();
        res.set("ProductName", "Nx")
            .set(
                "FileDescription",
                "Nx Native Module - High-performance build system operations",
            )
            .set("CompanyName", "Nx")
            .set("LegalCopyright", "Copyright (c) Nrwl. MIT License.")
            .set("OriginalFilename", "nx.node")
            .set("InternalName", "nx");

        if let Err(e) = res.compile() {
            // Don't fail the build if resource compilation fails
            // (e.g., when cross-compiling from non-Windows)
            eprintln!("cargo:warning=Failed to compile Windows resources: {}", e);
        }
    }
}

/// Renders the TS helpers for the daemon protocol on every build; napi renders
/// the types themselves into `index.d.ts`. CI only checks the helpers, so a
/// change that was not regenerated and committed fails there.
fn generate_daemon_types() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/daemon/generated");
    println!("cargo:rerun-if-changed=src/daemon/generated");
    println!("cargo:rerun-if-env-changed=CI");
    let check_only = std::env::var("CI").is_ok_and(|ci| ci == "true" || ci == "1");
    let stale = nx_daemon_protocol::typescript::sync(&dir, check_only)
        .unwrap_or_else(|e| panic!("could not sync {}: {e}", dir.display()));
    if check_only && !stale.is_empty() {
        panic!(
            "These generated daemon types are stale: {}. Build the nx crate locally and commit the result.",
            stale.join(", ")
        );
    }
}
