#[napi]
pub fn log_debug(message: String) {
    nx_core::logger::console::log_debug(message);
}
