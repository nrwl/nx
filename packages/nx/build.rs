extern crate napi_build;

fn main() {
    static_vcruntime::metabuild();
    napi_build::setup();

    // napi references N-API symbols from code every binary links, and a
    // `cargo test` binary has no Node to provide them, so resolve them lazily.
    // https://github.com/napi-rs/napi-rs/issues/2585
    match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("macos") => println!("cargo:rustc-link-arg=-Wl,-undefined,dynamic_lookup"),
        Ok("linux") => println!("cargo:rustc-link-arg=-Wl,--warn-unresolved-symbols"),
        // napi-build exports emnapi v2's `emnapi_{create,delete}_env`, which emnapi 1.x lacks.
        // rustc stopped passing this to wasm-ld in 1.97; restore it so the missing exports are skipped.
        Ok("wasi") => println!("cargo:rustc-link-arg=--allow-undefined"),
        _ => {}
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
