//! The `NX_MSG_<length>:<payload>` framing of Nx's message sockets

const HEADER_PREFIX: &[u8] = b"NX_MSG_";
// `NX_MSG_`, 16 digits and `:`
const MAX_HEADER_LENGTH: usize = HEADER_PREFIX.len() + 16 + 1;

#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    Incomplete,
    Broken,
    /// The payload's range in the buffer, and where the frame ends
    Message {
        start: usize,
        end: usize,
    },
}

/// `consumeMessagesFromSocket`'s framing: `NX_MSG_<length>:<payload>`
pub fn next_frame(buffered: &[u8], max_message_size: f64) -> Frame {
    for (i, expected) in HEADER_PREFIX.iter().enumerate() {
        match buffered.get(i) {
            None => return Frame::Incomplete,
            Some(byte) if byte != expected => return Frame::Broken,
            Some(_) => {}
        }
    }
    let mut length: u64 = 0;
    let head = &buffered[..buffered.len().min(MAX_HEADER_LENGTH)];
    for (i, &byte) in head.iter().enumerate().skip(HEADER_PREFIX.len()) {
        if byte == b':' {
            if i == HEADER_PREFIX.len()
                || length == 0
                || (max_message_size > 0.0 && length as f64 > max_message_size)
            {
                return Frame::Broken;
            }
            let start = i + 1;
            let Some(end) = usize::try_from(length)
                .ok()
                .and_then(|l| start.checked_add(l))
            else {
                return Frame::Broken;
            };
            return if buffered.len() < end {
                Frame::Incomplete
            } else {
                Frame::Message { start, end }
            };
        }
        if !byte.is_ascii_digit() {
            return Frame::Broken;
        }
        length = length * 10 + u64::from(byte - b'0');
    }
    if head.len() >= MAX_HEADER_LENGTH {
        Frame::Broken
    } else {
        Frame::Incomplete
    }
}
