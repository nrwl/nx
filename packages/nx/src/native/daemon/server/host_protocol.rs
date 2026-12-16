//! Frames between the daemon and its JS host, inside the usual `NX_MSG_`
//! framing: a kind byte, a big-endian u32 connection id, then the body.
//! Client bytes travel as they are. Mirrors `daemon/server/js-host/protocol.ts`.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::ipc::message_pack;
use crate::types::FileData;
use crate::watch::types::WatchEvent;
use crate::workspace::context::ChangeBatch;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    /// Daemon → host: one client message. Host → daemon: bytes for the client.
    ClientData = 1,
    /// Daemon → host: the client disconnected. Host → daemon: close the client.
    ClientEnd = 2,
    /// A MessagePack [`DaemonToHost`] or [`HostToDaemon`].
    Control = 3,
}

impl TryFrom<u8> for FrameKind {
    type Error = String;

    fn try_from(byte: u8) -> Result<Self, Self::Error> {
        match byte {
            1 => Ok(Self::ClientData),
            2 => Ok(Self::ClientEnd),
            3 => Ok(Self::Control),
            other => Err(format!("Unknown JS host frame kind {other}")),
        }
    }
}

const HEADER_LENGTH: usize = 5;

#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    pub kind: FrameKind,
    pub connection: u32,
    pub body: Vec<u8>,
}

impl Frame {
    pub fn new(kind: FrameKind, connection: u32, body: Vec<u8>) -> Self {
        Self {
            kind,
            connection,
            body,
        }
    }

    pub fn control(connection: u32, message: &DaemonToHost) -> anyhow::Result<Self> {
        Ok(Self::new(
            FrameKind::Control,
            connection,
            message_pack::encode(message).map_err(|e| anyhow::anyhow!(e.to_string()))?,
        ))
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER_LENGTH + self.body.len());
        out.push(self.kind as u8);
        out.extend_from_slice(&self.connection.to_be_bytes());
        out.extend_from_slice(&self.body);
        out
    }

    pub fn decode(mut payload: Vec<u8>) -> Result<Self, String> {
        if payload.len() < HEADER_LENGTH {
            return Err(format!(
                "A JS host frame needs {HEADER_LENGTH} header bytes, got {}",
                payload.len()
            ));
        }
        let kind = FrameKind::try_from(payload[0])?;
        let connection = u32::from_be_bytes([payload[1], payload[2], payload[3], payload[4]]);
        let body = payload.split_off(HEADER_LENGTH);
        Ok(Self {
            kind,
            connection,
            body,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DaemonToHost {
    ClientEnv {
        env: HashMap<String, String>,
    },
    WorkspaceChanges {
        batch: WireChangeBatch,
    },
    WatchEvents {
        events: Vec<WatchEvent>,
    },
    WatcherError {
        message: String,
    },
    Shutdown {
        reason: String,
    },
    /// Runs a JS-only function for the daemon, answered by a [`HostToDaemon::Reply`].
    Call {
        id: u64,
        method: String,
        args: crate::ipc::value::DaemonValue,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum HostToDaemon {
    HostReady,
    /// The graph needs rebuilding for a change only the host saw, such as a
    /// client env that plugins read.
    InvalidateGraph,
    /// A client's env, for the plugin workers the daemon runs. `spawn_env`
    /// is what a worker started later gets.
    #[serde(rename_all = "camelCase")]
    SetWorkerEnv {
        env: std::collections::HashMap<String, String>,
        spawn_env: std::collections::HashMap<String, String>,
    },
    /// What a [`DaemonToHost::Call`] returned, or the message it threw.
    Reply {
        id: u64,
        #[serde(default)]
        value: Option<crate::ipc::value::DaemonValue>,
        #[serde(default)]
        error: Option<String>,
    },
}

/// A [`ChangeBatch`] as JS reads one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireChangeBatch {
    pub seq: i64,
    pub created_files: Vec<FileData>,
    pub updated_files: Vec<FileData>,
    pub deleted_files: Vec<String>,
}

impl From<ChangeBatch> for WireChangeBatch {
    fn from(batch: ChangeBatch) -> Self {
        Self {
            seq: batch.seq,
            created_files: batch.created_files,
            updated_files: batch.updated_files,
            deleted_files: batch.deleted_files,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip() {
        let frame = Frame::new(FrameKind::ClientData, 7, b"NX_MSG_2:{}".to_vec());
        assert_eq!(Frame::decode(frame.encode()).unwrap(), frame);
    }

    #[test]
    fn a_short_frame_is_an_error() {
        assert!(Frame::decode(vec![1, 0, 0]).is_err());
    }

    #[test]
    fn control_messages_carry_their_type() {
        let frame = Frame::control(
            0,
            &DaemonToHost::Shutdown {
                reason: "done".into(),
            },
        )
        .unwrap();
        let value: crate::ipc::value::DaemonValue =
            crate::ipc::framing::deserialize(&frame.body, None).unwrap();
        assert_eq!(
            serde_json::to_value(&value).unwrap(),
            serde_json::json!({"type": "SHUTDOWN", "reason": "done"})
        );
    }

    #[test]
    fn reads_the_worker_env_the_host_sends() {
        let message: HostToDaemon = serde_json::from_value(serde_json::json!({
            "type": "SET_WORKER_ENV",
            "env": {"NX_X": "1"},
            "spawnEnv": {"PATH": "/bin"},
        }))
        .unwrap();
        assert_eq!(
            message,
            HostToDaemon::SetWorkerEnv {
                env: [("NX_X".into(), "1".into())].into(),
                spawn_env: [("PATH".into(), "/bin".into())].into(),
            }
        );
    }
}
