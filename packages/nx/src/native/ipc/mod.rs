//! The socket message format Nx processes share: `NX_MSG_` framing around a
//! JSON or MessagePack payload, and its conversion to and from JS values.

#[cfg(not(target_arch = "wasm32"))]
pub mod connection;
pub mod decode;
pub mod framing;
pub mod js;
pub mod message_pack;
pub mod relayed;
pub mod serde_value;
pub mod to_js;
pub mod value;
