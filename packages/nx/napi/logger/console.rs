#[napi]
pub fn log_debug(message: String) {
    crate::native::logger::console::log_debug(message);
}
