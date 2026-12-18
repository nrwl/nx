/// This process's id. `std::process::id()` panics on WASI, so there it is a
/// random id that stays the same for the life of the process.
pub fn process_id() -> u32 {
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::process::id()
    }
    #[cfg(target_arch = "wasm32")]
    {
        static ID: std::sync::LazyLock<u32> = std::sync::LazyLock::new(rand::random);
        *ID
    }
}
