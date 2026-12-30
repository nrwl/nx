//! The socket message format Nx processes share: `NX_MSG_` framing around a
//! JSON or MessagePack payload.

#![deny(clippy::disallowed_methods)]

#[cfg(not(target_arch = "wasm32"))]
pub mod connection;
pub mod decode;
pub mod framing;
pub mod message_pack;
pub mod relayed;
pub mod serde_value;
pub mod sink_serializer;
pub mod value;
