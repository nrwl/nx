//! Reads JS values for `Js<T>`, so they cross the binding without a
//! serialization format and at any size; napi's own JSON value conversion
//! refuses more than a million values.

use napi::bindgen_prelude::*;
use napi::sys;
use nx_core::ipc::value::DaemonValue;
use std::borrow::Cow;
use std::ptr;

pub(crate) unsafe fn type_of(env: sys::napi_env, value: sys::napi_value) -> Result<i32> {
    let mut ty = 0;
    check_status!(unsafe { sys::napi_typeof(env, value, &mut ty) })?;
    Ok(ty)
}

/// What `toJSON` receives: the property or index the value sits under.
#[derive(Clone, Copy)]
pub(crate) enum Key {
    Root,
    Index(u32),
    Name(sys::napi_value),
}

/// Reads JS values for one conversion, reusing what repeats across them.
pub(crate) struct JsReader {
    pub(crate) env: sys::napi_env,
    to_json: sys::napi_value,
    /// `Boolean.prototype.valueOf`, which reads a Boolean's own value as JSON
    /// does, whatever the object's `valueOf` is.
    boolean_value_of: sys::napi_value,
    /// `Object.prototype` and `Array.prototype`, whose instances need no
    /// unboxing check.
    plain: [sys::napi_value; 2],
    /// `Number`, `String` and `Boolean`, whose instances JSON unboxes.
    wrappers: [sys::napi_value; 3],
    buf: Vec<u8>,
}

impl JsReader {
    pub(crate) unsafe fn new(env: sys::napi_env) -> Result<Self> {
        let mut global = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_global(env, &mut global) })?;
        let mut wrappers = [ptr::null_mut(); 3];
        for (wrapper, name) in wrappers.iter_mut().zip([c"Number", c"String", c"Boolean"]) {
            check_status!(unsafe {
                sys::napi_get_named_property(env, global, name.as_ptr(), wrapper)
            })?;
        }
        let mut boolean_prototype = ptr::null_mut();
        check_status!(unsafe {
            sys::napi_get_named_property(
                env,
                wrappers[2],
                c"prototype".as_ptr(),
                &mut boolean_prototype,
            )
        })?;
        let mut boolean_value_of = ptr::null_mut();
        check_status!(unsafe {
            sys::napi_get_named_property(
                env,
                boolean_prototype,
                c"valueOf".as_ptr(),
                &mut boolean_value_of,
            )
        })?;
        let mut plain = [ptr::null_mut(); 2];
        for (prototype, name) in plain.iter_mut().zip([c"Object", c"Array"]) {
            let mut constructor = ptr::null_mut();
            check_status!(unsafe {
                sys::napi_get_named_property(env, global, name.as_ptr(), &mut constructor)
            })?;
            check_status!(unsafe {
                sys::napi_get_named_property(env, constructor, c"prototype".as_ptr(), prototype)
            })?;
        }
        Ok(Self {
            env,
            to_json: unsafe { <&str>::to_napi_value(env, "toJSON")? },
            boolean_value_of,
            plain,
            wrappers,
            buf: Vec::with_capacity(256),
        })
    }

    unsafe fn key(&mut self, key: Key) -> Result<sys::napi_value> {
        match key {
            Key::Name(name) => Ok(name),
            Key::Root => unsafe { <&str>::to_napi_value(self.env, "") },
            Key::Index(i) => unsafe { String::to_napi_value(self.env, i.to_string()) },
        }
    }

    /// The value `JSON.stringify` would write in place of `value`, after its
    /// `toJSON` and unboxing, and that value's type.
    pub(crate) unsafe fn resolve(
        &mut self,
        value: sys::napi_value,
        key: Key,
    ) -> Result<(sys::napi_value, i32)> {
        let env = self.env;
        let ty = unsafe { type_of(env, value)? };
        if ty != sys::ValueType::napi_object {
            return Ok((value, ty));
        }
        let mut to_json = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_property(env, value, self.to_json, &mut to_json) })?;
        if unsafe { type_of(env, to_json)? } != sys::ValueType::napi_function {
            return unsafe { self.unbox(value) };
        }
        let arg = unsafe { self.key(key)? };
        let mut result = ptr::null_mut();
        check_status!(unsafe {
            sys::napi_call_function(env, value, to_json, 1, &arg, &mut result)
        })?;
        let ty = unsafe { type_of(env, result)? };
        if ty != sys::ValueType::napi_object {
            return Ok((result, ty));
        }
        unsafe { self.unbox(result) }
    }

    /// An object's primitive when it is a `Number`, `String` or `Boolean`,
    /// converted as `JSON.stringify` converts it.
    unsafe fn unbox(&mut self, object: sys::napi_value) -> Result<(sys::napi_value, i32)> {
        let env = self.env;
        let mut prototype = ptr::null_mut();
        check_status!(unsafe { sys::napi_get_prototype(env, object, &mut prototype) })?;
        for plain in self.plain {
            let mut is_plain = false;
            check_status!(unsafe {
                sys::napi_strict_equals(env, prototype, plain, &mut is_plain)
            })?;
            if is_plain {
                return Ok((object, sys::ValueType::napi_object));
            }
        }
        for (i, wrapper) in self.wrappers.into_iter().enumerate() {
            let mut is_wrapper = false;
            check_status!(unsafe { sys::napi_instanceof(env, object, wrapper, &mut is_wrapper) })?;
            if !is_wrapper {
                continue;
            }
            let mut result = ptr::null_mut();
            let (status, ty) = match i {
                0 => (
                    unsafe { sys::napi_coerce_to_number(env, object, &mut result) },
                    sys::ValueType::napi_number,
                ),
                1 => (
                    unsafe { sys::napi_coerce_to_string(env, object, &mut result) },
                    sys::ValueType::napi_string,
                ),
                _ => (
                    unsafe {
                        sys::napi_call_function(
                            env,
                            object,
                            self.boolean_value_of,
                            0,
                            ptr::null(),
                            &mut result,
                        )
                    },
                    sys::ValueType::napi_boolean,
                ),
            };
            check_status!(status)?;
            return Ok((result, ty));
        }
        Ok((object, sys::ValueType::napi_object))
    }

    /// One call into the reused buffer when the string fits. UTF-8 output
    /// writes an unpaired surrogate as U+FFFD, so a U+FFFD is checked against
    /// the UTF-16, and a real unpaired surrogate refused rather than replaced.
    pub(crate) unsafe fn string(&mut self, value: sys::napi_value) -> Result<String> {
        Ok(unsafe { self.str(value)? }.into_owned())
    }

    /// `string`, borrowed from the reused buffer unless the UTF-16 check ran.
    pub(crate) unsafe fn str(&mut self, value: sys::napi_value) -> Result<Cow<'_, str>> {
        let mut len = 0;
        loop {
            let cap = self.buf.capacity();
            check_status!(unsafe {
                sys::napi_get_value_string_utf8(
                    self.env,
                    value,
                    self.buf.as_mut_ptr().cast(),
                    cap,
                    &mut len,
                )
            })?;
            // A string that did not fit is cut at a character boundary, up to
            // four bytes short of the buffer.
            if len + 4 < cap {
                break;
            }
            check_status!(unsafe {
                sys::napi_get_value_string_utf8(self.env, value, ptr::null_mut(), 0, &mut len)
            })?;
            self.buf.reserve(len + 8);
        }
        // SAFETY: napi wrote `len` bytes of UTF-8.
        let bytes = unsafe { std::slice::from_raw_parts(self.buf.as_ptr(), len) };
        if bytes.windows(3).any(|w| w == [0xef, 0xbf, 0xbd]) {
            return unsafe { read_utf16(self.env, value) }.map(Cow::Owned);
        }
        // SAFETY: napi wrote UTF-8.
        Ok(Cow::Borrowed(unsafe {
            std::str::from_utf8_unchecked(bytes)
        }))
    }
}

/// A Rust string holds no unpaired UTF-16 surrogate, so a value read here
/// refuses one rather than change it. Plain `String` parameters go through
/// napi's own conversion, which writes U+FFFD, as replies do.
unsafe fn read_utf16(env: sys::napi_env, value: sys::napi_value) -> Result<String> {
    let mut len = 0;
    check_status!(unsafe {
        sys::napi_get_value_string_utf16(env, value, ptr::null_mut(), 0, &mut len)
    })?;
    let mut units = vec![0u16; len + 1];
    check_status!(unsafe {
        sys::napi_get_value_string_utf16(env, value, units.as_mut_ptr(), len + 1, &mut len)
    })?;
    units.truncate(len);
    String::from_utf16(&units).map_err(|_| {
        Error::new(
            Status::InvalidArg,
            "Cannot send a string with an unpaired UTF-16 surrogate",
        )
    })
}

pub(crate) unsafe fn read_bigint(
    env: sys::napi_env,
    value: sys::napi_value,
) -> Result<DaemonValue> {
    // A null sign and buffer ask only for the word count.
    let mut count = 0;
    check_status!(unsafe {
        sys::napi_get_value_bigint_words(env, value, ptr::null_mut(), &mut count, ptr::null_mut())
    })?;
    // N-API reports zero with no words; the wire format needs at least one.
    let mut sign = 0;
    let mut words = vec![0u64; count.max(1)];
    check_status!(unsafe {
        sys::napi_get_value_bigint_words(env, value, &mut sign, &mut count, words.as_mut_ptr())
    })?;
    Ok(DaemonValue::BigInt {
        negative: sign == 1,
        words,
    })
}
