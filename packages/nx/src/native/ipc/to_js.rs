//! Builds JS values straight from a payload's bytes. Keys, and short strings
//! while they keep repeating, are created once per payload, and each object
//! gets its properties in one call.

use hashbrown::HashMap;
use napi::bindgen_prelude::*;
use napi::sys;
use std::ptr;

use super::decode::{Sink, decode};
use super::message_pack::MESSAGE_PACK_MARKER;

/// An object with this many properties starts in dictionary mode, as
/// `JSON.parse` builds one. Added one at a time to a fast-mode object, each
/// property copies the object's growing hidden class.
const DICTIONARY_PROPERTIES: usize = 32;

/// Arrays this long are filled with `Array.prototype.push`, a chunk per call,
/// since each napi call sets up its own exception scope in V8.
const PUSHED_ARRAY_LENGTH: usize = 16;
const PUSH_CHUNK: usize = 8192;

/// Value strings this short are worth looking up before creating.
const CACHED_STRING_LENGTH: usize = 48;

/// Value strings are cached only while a quarter of the first this many
/// lookups hit. A file list's hashes never repeat, and caching them costs a
/// hash and a copy each.
const VALUE_CACHE_SAMPLE: u32 = 4096;

pub struct JsSink {
    env: sys::napi_env,
    /// MessagePack literals in the order they were read.
    literals: Vec<sys::napi_value>,
    strings: HashMap<Box<str>, sys::napi_value>,
    cache_values: bool,
    value_lookups: u32,
    value_hits: u32,
    /// `Array.prototype.push`, looked up on the first long array.
    push: Option<sys::napi_value>,
}

impl JsSink {
    /// # Safety
    /// `env` must be the current JS thread's env, and the values built here
    /// are only valid in its current handle scope.
    pub unsafe fn new(env: sys::napi_env) -> Self {
        Self {
            env,
            literals: Vec::new(),
            strings: HashMap::default(),
            cache_values: true,
            value_lookups: 0,
            value_hits: 0,
            push: None,
        }
    }

    fn cached_string(&mut self, s: &str) -> Result<(sys::napi_value, bool)> {
        if let Some(value) = self.strings.get(s) {
            return Ok((*value, true));
        }
        let value = self.create_string(s)?;
        self.strings.insert(s.into(), value);
        Ok((value, false))
    }

    fn value_string(&mut self, s: &str) -> Result<sys::napi_value> {
        if !self.cache_values || s.len() > CACHED_STRING_LENGTH {
            return self.create_string(s);
        }
        let (value, hit) = self.cached_string(s)?;
        self.value_lookups += 1;
        self.value_hits += u32::from(hit);
        if self.value_lookups == VALUE_CACHE_SAMPLE && self.value_hits * 4 < VALUE_CACHE_SAMPLE {
            self.cache_values = false;
        }
        Ok(value)
    }

    fn create_string(&mut self, s: &str) -> Result<sys::napi_value> {
        let mut value = ptr::null_mut();
        // Latin-1 is a plain copy; ASCII, as most of a graph is, reads the same.
        let status = if s.is_ascii() {
            unsafe {
                sys::napi_create_string_latin1(
                    self.env,
                    s.as_ptr().cast(),
                    s.len() as isize,
                    &mut value,
                )
            }
        } else {
            unsafe {
                sys::napi_create_string_utf8(
                    self.env,
                    s.as_ptr().cast(),
                    s.len() as isize,
                    &mut value,
                )
            }
        };
        check_status!(status)?;
        Ok(value)
    }

    /// V8 moves an object to dictionary mode when a property is deleted.
    unsafe fn make_dictionary(&mut self, object: sys::napi_value) -> Result<()> {
        let (key, _) = self.cached_string("__nx_dictionary__")?;
        let mut value = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_null(self.env, &mut value) })?;
        check_status!(unsafe { sys::napi_set_property(self.env, object, key, value) })?;
        let mut deleted = false;
        check_status!(unsafe { sys::napi_delete_property(self.env, object, key, &mut deleted) })?;
        Ok(())
    }

    unsafe fn push(&mut self) -> Result<sys::napi_value> {
        if let Some(push) = self.push {
            return Ok(push);
        }
        let mut global = ptr::null_mut();
        let mut array = ptr::null_mut();
        let mut prototype = ptr::null_mut();
        let mut push = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_global(self.env, &mut global) })?;
        check_status!(unsafe {
            sys::napi_get_named_property(self.env, global, c"Array".as_ptr(), &mut array)
        })?;
        check_status!(unsafe {
            sys::napi_get_named_property(self.env, array, c"prototype".as_ptr(), &mut prototype)
        })?;
        check_status!(unsafe {
            sys::napi_get_named_property(self.env, prototype, c"push".as_ptr(), &mut push)
        })?;
        self.push = Some(push);
        Ok(push)
    }

    fn literal(&self, index: usize) -> std::result::Result<sys::napi_value, String> {
        self.literals.get(index).copied().ok_or_else(|| {
            format!(
                "MessagePack string reference {index} points past the {} strings read so far",
                self.literals.len()
            )
        })
    }
}

fn reason(error: napi::Error) -> String {
    error.reason.clone()
}

impl Sink for JsSink {
    type Value = sys::napi_value;
    type Key = sys::napi_value;

    fn null(&mut self) -> std::result::Result<sys::napi_value, String> {
        let mut value = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_null(self.env, &mut value) }).map_err(reason)?;
        Ok(value)
    }

    fn bool(&mut self, b: bool) -> std::result::Result<sys::napi_value, String> {
        let mut value = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_boolean(self.env, b, &mut value) }).map_err(reason)?;
        Ok(value)
    }

    fn number(&mut self, n: f64) -> std::result::Result<sys::napi_value, String> {
        let mut value = ptr::null_mut();
        // A small integer is a V8 Smi, which needs no heap number.
        let status = if n.fract() == 0.0
            && n.abs() <= f64::from(i32::MAX)
            && !(n == 0.0 && n.is_sign_negative())
        {
            unsafe { sys::napi_create_int32(self.env, n as i32, &mut value) }
        } else {
            unsafe { sys::napi_create_double(self.env, n, &mut value) }
        };
        check_status!(status).map_err(reason)?;
        Ok(value)
    }

    fn bigint(
        &mut self,
        negative: bool,
        words: Vec<u64>,
    ) -> std::result::Result<sys::napi_value, String> {
        let mut value = ptr::null_mut();
        check_status!(unsafe {
            sys::napi_create_bigint_words(
                self.env,
                i32::from(negative),
                words.len(),
                words.as_ptr(),
                &mut value,
            )
        })
        .map_err(reason)?;
        Ok(value)
    }

    fn binary(&mut self, bytes: &[u8]) -> std::result::Result<sys::napi_value, String> {
        let mut data = ptr::null_mut();
        let mut value = ptr::null_mut();
        check_status!(unsafe {
            sys::napi_create_buffer_copy(
                self.env,
                bytes.len(),
                bytes.as_ptr().cast(),
                &mut data,
                &mut value,
            )
        })
        .map_err(reason)?;
        Ok(value)
    }

    fn string(&mut self, s: &str, literal: bool) -> std::result::Result<sys::napi_value, String> {
        let value = self.value_string(s).map_err(reason)?;
        if literal {
            self.literals.push(value);
        }
        Ok(value)
    }

    fn reference(&mut self, index: usize) -> std::result::Result<sys::napi_value, String> {
        self.literal(index)
    }

    fn key(&mut self, s: &str, literal: bool) -> std::result::Result<sys::napi_value, String> {
        let (value, _) = self.cached_string(s).map_err(reason)?;
        if literal {
            self.literals.push(value);
        }
        Ok(value)
    }

    fn key_reference(&mut self, index: usize) -> std::result::Result<sys::napi_value, String> {
        self.literal(index)
    }

    fn array(
        &mut self,
        items: Vec<sys::napi_value>,
    ) -> std::result::Result<sys::napi_value, String> {
        let mut array = ptr::null_mut();
        if items.len() < PUSHED_ARRAY_LENGTH {
            check_status!(unsafe {
                sys::napi_create_array_with_length(self.env, items.len(), &mut array)
            })
            .map_err(reason)?;
            for (i, item) in items.into_iter().enumerate() {
                check_status!(unsafe { sys::napi_set_element(self.env, array, i as u32, item) })
                    .map_err(reason)?;
            }
            return Ok(array);
        }
        check_status!(unsafe { sys::napi_create_array(self.env, &mut array) }).map_err(reason)?;
        let push = unsafe { self.push() }.map_err(reason)?;
        for chunk in items.chunks(PUSH_CHUNK) {
            let mut ignored = ptr::null_mut();
            check_status!(unsafe {
                sys::napi_call_function(
                    self.env,
                    array,
                    push,
                    chunk.len(),
                    chunk.as_ptr(),
                    &mut ignored,
                )
            })
            .map_err(reason)?;
        }
        Ok(array)
    }

    fn object(
        &mut self,
        entries: Vec<(sys::napi_value, sys::napi_value)>,
    ) -> std::result::Result<sys::napi_value, String> {
        let mut object = ptr::null_mut();
        check_status!(unsafe { sys::napi_create_object(self.env, &mut object) }).map_err(reason)?;
        if entries.len() >= DICTIONARY_PROPERTIES {
            unsafe { self.make_dictionary(object) }.map_err(reason)?;
        }
        let descriptors: Vec<sys::napi_property_descriptor> = entries
            .into_iter()
            .map(|(name, value)| sys::napi_property_descriptor {
                utf8name: ptr::null(),
                name,
                method: None,
                getter: None,
                setter: None,
                value,
                attributes: sys::PropertyAttributes::writable
                    | sys::PropertyAttributes::enumerable
                    | sys::PropertyAttributes::configurable,
                data: ptr::null_mut(),
            })
            .collect();
        check_status!(unsafe {
            sys::napi_define_properties(self.env, object, descriptors.len(), descriptors.as_ptr())
        })
        .map_err(reason)?;
        Ok(object)
    }
}

/// The JS value of a JSON or MessagePack payload.
///
/// # Safety
/// `env` must be the current JS thread's env.
pub unsafe fn payload_to_js(env: sys::napi_env, payload: &[u8]) -> Result<sys::napi_value> {
    let mut sink = unsafe { JsSink::new(env) };
    decode(payload, &mut sink).map_err(napi::Error::from_reason)
}

/// As `payload_to_js`, but a JSON payload goes through `JSON.parse`. That is
/// faster for a large payload whose strings rarely repeat, such as a project
/// graph; `JsSink`'s string cache wins when they do, as in task hashes.
///
/// # Safety
/// `env` must be the current JS thread's env.
pub unsafe fn parsed_payload_to_js(env: sys::napi_env, payload: &[u8]) -> Result<sys::napi_value> {
    match payload.first() {
        Some(&b) if b != MESSAGE_PACK_MARKER && b != 0xff => unsafe { json_parse(env, payload) },
        _ => unsafe { payload_to_js(env, payload) },
    }
}

unsafe fn json_parse(env: sys::napi_env, payload: &[u8]) -> Result<sys::napi_value> {
    let text = std::str::from_utf8(payload).map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let mut string = ptr::null_mut();
    check_status!(unsafe {
        sys::napi_create_string_utf8(env, text.as_ptr().cast(), text.len() as isize, &mut string)
    })?;
    let mut global = ptr::null_mut();
    check_status!(unsafe { sys::napi_get_global(env, &mut global) })?;
    let mut json = ptr::null_mut();
    check_status!(unsafe {
        sys::napi_get_named_property(env, global, c"JSON".as_ptr(), &mut json)
    })?;
    let mut parse = ptr::null_mut();
    check_status!(unsafe {
        sys::napi_get_named_property(env, json, c"parse".as_ptr(), &mut parse)
    })?;
    let mut value = ptr::null_mut();
    let status = unsafe { sys::napi_call_function(env, json, parse, 1, &string, &mut value) };
    if status == sys::Status::napi_pending_exception {
        let mut exception = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_and_clear_last_exception(env, &mut exception) })?;
        let mut message = ptr::null_mut();
        check_status!(unsafe { sys::napi_coerce_to_string(env, exception, &mut message) })?;
        return Err(napi::Error::from_reason(unsafe {
            String::from_napi_value(env, message)?
        }));
    }
    check_status!(status)?;
    Ok(value)
}
