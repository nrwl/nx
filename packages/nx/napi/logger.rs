pub mod console;

/// Runs once when the native module is loaded, so nothing else has to call it.
#[module_init]
fn enable_logger() {
    crate::native::logger::enable_logger();
}
