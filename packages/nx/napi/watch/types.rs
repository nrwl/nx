use crate::native::watch::types;

#[napi(string_enum)]
pub enum EventType {
    #[allow(non_camel_case_types)]
    delete,
    #[allow(non_camel_case_types)]
    update,
    #[allow(non_camel_case_types)]
    create,
    /// The kernel dropped events (e.g. an inotify queue overflow); per-path
    /// events cannot be trusted complete and consumers must re-walk.
    #[allow(non_camel_case_types)]
    rescan,
}

impl From<types::EventType> for EventType {
    fn from(event_type: types::EventType) -> Self {
        match event_type {
            types::EventType::delete => EventType::delete,
            types::EventType::update => EventType::update,
            types::EventType::create => EventType::create,
            types::EventType::rescan => EventType::rescan,
        }
    }
}

#[napi(object)]
pub struct WatchEvent {
    pub path: String,
    pub r#type: EventType,
}

impl From<types::WatchEvent> for WatchEvent {
    fn from(event: types::WatchEvent) -> Self {
        WatchEvent {
            path: event.path,
            r#type: event.r#type.into(),
        }
    }
}
