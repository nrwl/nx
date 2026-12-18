//! Reads and writes the MessagePack that socket messages use under
//! `NX_NATIVE_EXPERIMENT`; the format is defined by
//! `packages/nx/src/utils/message-pack.ts`.
//!
//! A payload begins with `MESSAGE_PACK_MARKER`. Every string literal takes the
//! next index, and extension `STRING_REF_EXTENSION` repeats a tracked string
//! by that index. Extension `BIGINT_EXTENSION` holds a BigInt as a sign byte
//! and little-endian 64-bit words. A whole payload is written with
//! references, as the JS encoder writes it, so a JS reader decodes each
//! string once; a fragment appended to another payload is written without.

use serde::de::{
    self, DeserializeOwned, DeserializeSeed, EnumAccess, IntoDeserializer, MapAccess, SeqAccess,
    VariantAccess, Visitor,
};
use serde::ser::{self, Serialize};
use std::fmt;
use std::io;
use std::marker::PhantomData;
use xxhash_rust::xxh3::xxh3_64;

use super::value::BIGINT;

pub const MESSAGE_PACK_MARKER: u8 = 0xC1;
const BIGINT_EXTENSION: i8 = 1;
const STRING_REF_EXTENSION: i8 = 2;

/// Deeper than any message Nx sends, shallow enough to refuse a cycle.
pub const MAX_DEPTH: usize = 512;

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

#[derive(Debug)]
pub struct Error(String);

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

impl de::Error for Error {
    fn custom<T: fmt::Display>(message: T) -> Self {
        Error(message.to_string())
    }
}

impl ser::Error for Error {
    fn custom<T: fmt::Display>(message: T) -> Self {
        Error(message.to_string())
    }
}

fn error<T>(message: impl Into<String>) -> Result<T, Error> {
    Err(Error(message.into()))
}

/// One value's header and the bytes it owns. A container's items follow it.
#[derive(Clone, Copy)]
pub enum Token<'a> {
    Nil,
    Bool(bool),
    UInt(u64),
    Int(i64),
    Float(f64),
    Str(&'a str),
    Ref(usize),
    /// A sign byte, then little-endian 64-bit words.
    BigInt(&'a [u8]),
    Bin(&'a [u8]),
    Array(usize),
    Map(usize),
}

/// The sign and words of a `Token::BigInt`.
pub fn bigint_parts(bytes: &[u8]) -> (bool, Vec<u64>) {
    (
        bytes[0] != 0,
        bytes[1..]
            .chunks_exact(8)
            .map(|word| u64::from_le_bytes(word.try_into().unwrap()))
            .collect(),
    )
}

pub struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    /// A reader past the marker.
    pub fn new(payload: &'a [u8]) -> Result<Self, Error> {
        match payload.first() {
            Some(&MESSAGE_PACK_MARKER) => Ok(Self {
                bytes: payload,
                pos: 1,
            }),
            _ => error("Not a MessagePack payload: it does not begin with the MessagePack marker"),
        }
    }

    /// Bytes left. Each value takes one at least, so a container claiming
    /// more items than this is malformed and is not allocated for.
    pub fn remaining(&self) -> usize {
        self.bytes.len() - self.pos
    }

    pub fn finish(&self) -> Result<(), Error> {
        match self.remaining() {
            0 => Ok(()),
            n => error(format!("MessagePack payload has {n} bytes after its value")),
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], Error> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|end| *end <= self.bytes.len())
            .ok_or_else(|| Error("MessagePack payload ended early".into()))?;
        let bytes = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(bytes)
    }

    fn uint(&mut self, width: usize) -> Result<u64, Error> {
        Ok(self
            .take(width)?
            .iter()
            .fold(0, |acc, b| (acc << 8) | u64::from(*b)))
    }

    fn len(&mut self, width: usize) -> Result<usize, Error> {
        Ok(self.uint(width)? as usize)
    }

    fn str(&mut self, len: usize) -> Result<&'a str, Error> {
        std::str::from_utf8(self.take(len)?)
            .map_err(|_| Error("MessagePack string is not valid UTF-8".into()))
    }

    fn fixed<const N: usize>(&mut self) -> Result<[u8; N], Error> {
        Ok(self.take(N)?.try_into().unwrap())
    }

    pub fn token(&mut self) -> Result<Token<'a>, Error> {
        let b = self.take(1)?[0];
        Ok(match b {
            0x00..=0x7f => Token::UInt(u64::from(b)),
            0x80..=0x8f => Token::Map(usize::from(b & 0x0f)),
            0x90..=0x9f => Token::Array(usize::from(b & 0x0f)),
            0xa0..=0xbf => Token::Str(self.str(usize::from(b & 0x1f))?),
            0xc0 => Token::Nil,
            0xc1 => return error("Invalid MessagePack byte 0xc1"),
            0xc2 => Token::Bool(false),
            0xc3 => Token::Bool(true),
            0xc4..=0xc6 => {
                let len = self.len(1 << (b - 0xc4))?;
                Token::Bin(self.take(len)?)
            }
            0xc7..=0xc9 => {
                let len = self.len(1 << (b - 0xc7))?;
                self.ext(len)?
            }
            0xca => Token::Float(f64::from(f32::from_be_bytes(self.fixed()?))),
            0xcb => Token::Float(f64::from_be_bytes(self.fixed()?)),
            0xcc..=0xcf => Token::UInt(self.uint(1 << (b - 0xcc))?),
            0xd0 => Token::Int(i64::from(i8::from_be_bytes(self.fixed()?))),
            0xd1 => Token::Int(i64::from(i16::from_be_bytes(self.fixed()?))),
            0xd2 => Token::Int(i64::from(i32::from_be_bytes(self.fixed()?))),
            0xd3 => Token::Int(i64::from_be_bytes(self.fixed()?)),
            0xd4..=0xd8 => self.ext(1 << (b - 0xd4))?,
            0xd9..=0xdb => {
                let len = self.len(1 << (b - 0xd9))?;
                Token::Str(self.str(len)?)
            }
            0xdc => Token::Array(self.len(2)?),
            0xdd => Token::Array(self.len(4)?),
            0xde => Token::Map(self.len(2)?),
            0xdf => Token::Map(self.len(4)?),
            0xe0..=0xff => Token::Int(i64::from(b as i8)),
        })
    }

    fn ext(&mut self, len: usize) -> Result<Token<'a>, Error> {
        let kind = self.take(1)?[0] as i8;
        let data = self.take(len)?;
        match kind {
            STRING_REF_EXTENSION if matches!(len, 1 | 2 | 4) => Ok(Token::Ref(
                data.iter().fold(0, |acc, b| (acc << 8) | usize::from(*b)),
            )),
            STRING_REF_EXTENSION => error("Malformed string reference in MessagePack payload"),
            BIGINT_EXTENSION if len > 1 && (len - 1).is_multiple_of(8) => Ok(Token::BigInt(data)),
            BIGINT_EXTENSION => error("Malformed BigInt in MessagePack payload"),
            kind => error(format!("Unknown MessagePack extension type {kind}")),
        }
    }
}

/// Reads a marked payload into `T`. A reference copies its string when `T`
/// owns it, so `max_expanded` caps the bytes references may add. `None`
/// leaves them uncapped, as `NX_MAX_MESSAGE_SIZE=0` does.
pub fn deserialize<T: DeserializeOwned>(
    payload: &[u8],
    max_expanded: Option<u64>,
) -> Result<T, Error> {
    deserialize_seed(payload, max_expanded, PhantomData::<T>)
}

pub fn deserialize_seed<'a, S: DeserializeSeed<'a>>(
    payload: &'a [u8],
    max_expanded: Option<u64>,
    seed: S,
) -> Result<S::Value, Error> {
    let mut deserializer = Deserializer {
        reader: Reader::new(payload)?,
        literals: Vec::new(),
        budget: max_expanded.unwrap_or(u64::MAX),
        depth: 0,
    };
    let value = seed.deserialize(&mut deserializer)?;
    deserializer.reader.finish()?;
    Ok(value)
}

/// Reads a payload as serde values. Strings borrow from it. A BigInt arrives
/// as a newtype struct around its extension bytes, which `DaemonValue` reads.
pub struct Deserializer<'a> {
    reader: Reader<'a>,
    literals: Vec<&'a str>,
    budget: u64,
    depth: usize,
}

impl<'a> Deserializer<'a> {
    fn reference(&mut self, index: usize) -> Result<&'a str, Error> {
        let s = *self.literals.get(index).ok_or_else(|| {
            Error(format!(
                "MessagePack string reference {index} points past the {} strings read so far",
                self.literals.len()
            ))
        })?;
        self.budget = self.budget.checked_sub(s.len() as u64).ok_or_else(|| {
            Error("MessagePack string references expand past the maximum message size".into())
        })?;
        Ok(s)
    }

    fn string(&mut self, token: Token<'a>) -> Result<Option<&'a str>, Error> {
        match token {
            Token::Str(s) => {
                self.literals.push(s);
                Ok(Some(s))
            }
            Token::Ref(index) => self.reference(index).map(Some),
            _ => Ok(None),
        }
    }

    fn nested<V>(&mut self, read: impl FnOnce(&mut Self) -> Result<V, Error>) -> Result<V, Error> {
        if self.depth >= MAX_DEPTH {
            return error(format!(
                "MessagePack payload is nested deeper than {MAX_DEPTH} levels"
            ));
        }
        self.depth += 1;
        let value = read(self)?;
        self.depth -= 1;
        Ok(value)
    }
}

impl<'de> de::Deserializer<'de> for &mut Deserializer<'de> {
    type Error = Error;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        let token = self.reader.token()?;
        match token {
            Token::Nil => visitor.visit_unit(),
            Token::Bool(b) => visitor.visit_bool(b),
            Token::UInt(n) => visitor.visit_u64(n),
            Token::Int(n) => visitor.visit_i64(n),
            Token::Float(n) => visitor.visit_f64(n),
            Token::Str(_) | Token::Ref(_) => {
                let s = self.string(token)?.unwrap();
                visitor.visit_borrowed_str(s)
            }
            Token::BigInt(bytes) => visitor
                .visit_newtype_struct(de::value::BorrowedBytesDeserializer::<Error>::new(bytes)),
            Token::Bin(bytes) => visitor.visit_borrowed_bytes(bytes),
            Token::Array(len) => self.nested(|de| {
                let mut seq = Seq { de, left: len };
                let value = visitor.visit_seq(&mut seq)?;
                match seq.left {
                    0 => Ok(value),
                    _ => error("MessagePack array has more items than were read"),
                }
            }),
            Token::Map(len) => self.nested(|de| {
                let mut map = Map { de, left: len };
                let value = visitor.visit_map(&mut map)?;
                match map.left {
                    0 => Ok(value),
                    _ => error("MessagePack map has more entries than were read"),
                }
            }),
        }
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        if self.reader.peek() == Some(0xc0) {
            self.reader.take(1)?;
            visitor.visit_none()
        } else {
            visitor.visit_some(self)
        }
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        _name: &'static str,
        visitor: V,
    ) -> Result<V::Value, Error> {
        visitor.visit_newtype_struct(self)
    }

    /// A unit variant is its name; any other variant is a map of its name to
    /// its content.
    fn deserialize_enum<V: Visitor<'de>>(
        self,
        _name: &'static str,
        _variants: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Error> {
        let token = self.reader.token()?;
        if let Some(name) = self.string(token)? {
            return visitor.visit_enum(name.into_deserializer());
        }
        match token {
            Token::Map(1) => self.nested(|de| visitor.visit_enum(de)),
            _ => error("A MessagePack enum must be a string or a map with one entry"),
        }
    }

    fn is_human_readable(&self) -> bool {
        false
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
        bytes byte_buf unit unit_struct seq tuple tuple_struct map struct
        identifier ignored_any
    }
}

struct Seq<'d, 'de> {
    de: &'d mut Deserializer<'de>,
    left: usize,
}

impl<'de> SeqAccess<'de> for Seq<'_, 'de> {
    type Error = Error;

    fn next_element_seed<T: DeserializeSeed<'de>>(
        &mut self,
        seed: T,
    ) -> Result<Option<T::Value>, Error> {
        if self.left == 0 {
            return Ok(None);
        }
        self.left -= 1;
        seed.deserialize(&mut *self.de).map(Some)
    }

    fn size_hint(&self) -> Option<usize> {
        Some(self.left.min(self.de.reader.remaining()))
    }
}

struct Map<'d, 'de> {
    de: &'d mut Deserializer<'de>,
    left: usize,
}

impl<'de> MapAccess<'de> for Map<'_, 'de> {
    type Error = Error;

    fn next_key_seed<K: DeserializeSeed<'de>>(
        &mut self,
        seed: K,
    ) -> Result<Option<K::Value>, Error> {
        if self.left == 0 {
            return Ok(None);
        }
        self.left -= 1;
        seed.deserialize(&mut *self.de).map(Some)
    }

    fn next_value_seed<V: DeserializeSeed<'de>>(&mut self, seed: V) -> Result<V::Value, Error> {
        seed.deserialize(&mut *self.de)
    }

    fn size_hint(&self) -> Option<usize> {
        Some(self.left.min(self.de.reader.remaining() / 2))
    }
}

impl<'de> EnumAccess<'de> for &mut Deserializer<'de> {
    type Error = Error;
    type Variant = Self;

    fn variant_seed<V: DeserializeSeed<'de>>(self, seed: V) -> Result<(V::Value, Self), Error> {
        let variant = seed.deserialize(&mut *self)?;
        Ok((variant, self))
    }
}

impl<'de> VariantAccess<'de> for &mut Deserializer<'de> {
    type Error = Error;

    fn unit_variant(self) -> Result<(), Error> {
        de::Deserialize::deserialize(self)
    }

    fn newtype_variant_seed<T: DeserializeSeed<'de>>(self, seed: T) -> Result<T::Value, Error> {
        seed.deserialize(self)
    }

    fn tuple_variant<V: Visitor<'de>>(self, _len: usize, visitor: V) -> Result<V::Value, Error> {
        de::Deserializer::deserialize_seq(self, visitor)
    }

    fn struct_variant<V: Visitor<'de>>(
        self,
        _fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Error> {
        de::Deserializer::deserialize_map(self, visitor)
    }
}

/// Writes `value` as a marked payload.
pub fn encode<T: Serialize + ?Sized>(value: &T) -> Result<Vec<u8>, Error> {
    let mut out = vec![MESSAGE_PACK_MARKER];
    write_message(&mut out, value)?;
    Ok(out)
}

/// Appends `value` as a whole payload after its marker, repeating strings by
/// reference.
pub fn write_message<T: Serialize + ?Sized>(out: &mut Vec<u8>, value: &T) -> Result<(), Error> {
    let mut strings = StringTable::default();
    value.serialize(&mut Serializer {
        out,
        bigint: false,
        strings: Some(&mut strings),
    })
}

/// Appends `value` with no marker and no string references, so it can extend
/// a payload written elsewhere.
pub fn write<T: Serialize + ?Sized>(out: &mut Vec<u8>, value: &T) -> Result<(), Error> {
    value.serialize(&mut Serializer {
        out,
        bigint: false,
        strings: None,
    })
}

/// Strings this short are always tracked for reference.
const SHORT_STRING_LENGTH: usize = 16;
/// Long strings are judged in windows of this many lookups. Most are paths
/// and hashes that never repeat, and tracking them costs more than it saves,
/// so a window that hits under a quarter of the time stops new ones being
/// tracked.
const LONG_STRING_WINDOW: u32 = 4096;

/// The literals written so far, and the spans of those that can be
/// referenced.
#[derive(Default)]
struct StringTable {
    literals: u32,
    spans: hashbrown::HashTable<(u64, u32, usize, usize)>,
    long_lookups: u32,
    long_hits: u32,
    skips_long_strings: bool,
}

impl StringTable {
    fn count_long_lookup(&mut self, hit: bool) {
        self.long_lookups += 1;
        self.long_hits += u32::from(hit);
        if self.long_lookups == LONG_STRING_WINDOW {
            self.skips_long_strings = self.long_hits * 4 < LONG_STRING_WINDOW;
            self.long_lookups = 0;
            self.long_hits = 0;
        }
    }
}

/// Writes as the JS encoder does: numbers that are exact integers as
/// integers, other numbers as doubles.
pub struct Serializer<'o> {
    out: &'o mut Vec<u8>,
    /// The next bytes are a BigInt's, so they become the extension.
    bigint: bool,
    strings: Option<&'o mut StringTable>,
}

impl Serializer<'_> {
    fn uint(&mut self, n: u64) {
        match n {
            0..=0x7f => self.out.push(n as u8),
            0x80..=0xff => self.out.extend_from_slice(&[0xcc, n as u8]),
            0x100..=0xffff => {
                self.out.push(0xcd);
                self.out.extend_from_slice(&(n as u16).to_be_bytes());
            }
            0x1_0000..=0xffff_ffff => {
                self.out.push(0xce);
                self.out.extend_from_slice(&(n as u32).to_be_bytes());
            }
            _ => {
                self.out.push(0xcf);
                self.out.extend_from_slice(&n.to_be_bytes());
            }
        }
    }

    fn int(&mut self, n: i64) {
        match n {
            0.. => self.uint(n as u64),
            -32..=-1 => self.out.push(n as i8 as u8),
            -0x80..=-33 => self.out.extend_from_slice(&[0xd0, n as i8 as u8]),
            -0x8000..=-0x81 => {
                self.out.push(0xd1);
                self.out.extend_from_slice(&(n as i16).to_be_bytes());
            }
            -0x8000_0000..=-0x8001 => {
                self.out.push(0xd2);
                self.out.extend_from_slice(&(n as i32).to_be_bytes());
            }
            _ => {
                self.out.push(0xd3);
                self.out.extend_from_slice(&n.to_be_bytes());
            }
        }
    }

    fn float(&mut self, n: f64) {
        if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
            self.int(n as i64);
        } else {
            self.out.push(0xcb);
            self.out.extend_from_slice(&n.to_be_bytes());
        }
    }

    fn sized(
        &mut self,
        len: usize,
        fix: Option<(u8, usize)>,
        markers: [u8; 3],
    ) -> Result<(), Error> {
        match (fix, len) {
            (Some((base, max)), _) if len <= max => self.out.push(base | len as u8),
            (_, 0..=0xff) if markers[0] != 0 => {
                self.out.extend_from_slice(&[markers[0], len as u8])
            }
            (_, 0..=0xffff) => {
                self.out.push(markers[1]);
                self.out.extend_from_slice(&(len as u16).to_be_bytes());
            }
            _ => {
                let len = u32::try_from(len).map_err(|_| {
                    Error("MessagePack cannot hold more than 2^32 - 1 items".into())
                })?;
                self.out.push(markers[2]);
                self.out.extend_from_slice(&len.to_be_bytes());
            }
        }
        Ok(())
    }

    fn str(&mut self, s: &str) -> Result<(), Error> {
        let bytes = s.as_bytes();
        let mut literal = None;
        let mut hash = 0;
        if let Some(strings) = self.strings.as_deref_mut() {
            hash = xxh3_64(bytes);
            let out = &*self.out;
            let found = strings
                .spans
                .find(hash, |&(h, _, start, len)| {
                    h == hash && &out[start..start + len] == bytes
                })
                .map(|&(_, index, ..)| index);
            let long = bytes.len() > SHORT_STRING_LENGTH;
            if long {
                strings.count_long_lookup(found.is_some());
            }
            if let Some(index) = found {
                return match index {
                    0..=0xff => self.ext(STRING_REF_EXTENSION, &[index as u8]),
                    0x100..=0xffff => self.ext(STRING_REF_EXTENSION, &(index as u16).to_be_bytes()),
                    _ => self.ext(STRING_REF_EXTENSION, &index.to_be_bytes()),
                };
            }
            let index = strings.literals;
            strings.literals = index
                .checked_add(1)
                .ok_or_else(|| Error("MessagePack cannot number more than 2^32 strings".into()))?;
            if !long || !strings.skips_long_strings {
                literal = Some(index);
            }
        }
        self.sized(bytes.len(), Some((0xa0, 31)), [0xd9, 0xda, 0xdb])?;
        let start = self.out.len();
        self.out.extend_from_slice(bytes);
        if let (Some(index), Some(strings)) = (literal, self.strings.as_deref_mut()) {
            strings
                .spans
                .insert_unique(hash, (hash, index, start, bytes.len()), |&(h, ..)| h);
        }
        Ok(())
    }

    fn bin(&mut self, bytes: &[u8]) -> Result<(), Error> {
        self.sized(bytes.len(), None, [0xc4, 0xc5, 0xc6])?;
        self.out.extend_from_slice(bytes);
        Ok(())
    }

    fn ext(&mut self, kind: i8, data: &[u8]) -> Result<(), Error> {
        match data.len() {
            1 => self.out.push(0xd4),
            2 => self.out.push(0xd5),
            4 => self.out.push(0xd6),
            8 => self.out.push(0xd7),
            16 => self.out.push(0xd8),
            len => self.sized(len, None, [0xc7, 0xc8, 0xc9])?,
        }
        self.out.push(kind as u8);
        self.out.extend_from_slice(data);
        Ok(())
    }

    fn container(&mut self, kind: Container, len: Option<usize>) -> Result<Compound<'_>, Error> {
        let (fix, markers) = match kind {
            Container::Array => (0x90, [0, 0xdc, 0xdd]),
            Container::Map => (0x80, [0, 0xde, 0xdf]),
        };
        let patch_at = match len {
            Some(len) => {
                self.sized(len, Some((fix, 15)), markers)?;
                None
            }
            // An unknown length takes the widest header, filled in at the end.
            None => {
                self.out.push(markers[2]);
                self.out.extend_from_slice(&[0; 4]);
                Some(self.out.len() - 4)
            }
        };
        Ok(Compound {
            ser: Serializer {
                out: &mut *self.out,
                bigint: false,
                strings: self.strings.as_deref_mut(),
            },
            declared: len,
            patch_at,
            count: 0,
        })
    }

    fn variant(&mut self, variant: &str) -> Result<(), Error> {
        self.out.push(0x81);
        self.str(variant)
    }
}

#[derive(Clone, Copy)]
enum Container {
    Array,
    Map,
}

pub struct Compound<'s> {
    ser: Serializer<'s>,
    declared: Option<usize>,
    patch_at: Option<usize>,
    count: usize,
}

impl Compound<'_> {
    fn element<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), Error> {
        self.count += 1;
        value.serialize(&mut self.ser)
    }

    fn end(self) -> Result<(), Error> {
        if let Some(at) = self.patch_at {
            let count = u32::try_from(self.count)
                .map_err(|_| Error("MessagePack cannot hold more than 2^32 - 1 items".into()))?;
            self.ser.out[at..at + 4].copy_from_slice(&count.to_be_bytes());
        } else if self.declared != Some(self.count) {
            return error(format!(
                "Wrote {} items where {:?} were declared",
                self.count, self.declared
            ));
        }
        Ok(())
    }
}
impl<'s> ser::Serializer for &'s mut Serializer<'_> {
    type Ok = ();
    type Error = Error;
    type SerializeSeq = Compound<'s>;
    type SerializeTuple = Compound<'s>;
    type SerializeTupleStruct = Compound<'s>;
    type SerializeTupleVariant = Compound<'s>;
    type SerializeMap = Compound<'s>;
    type SerializeStruct = Compound<'s>;
    type SerializeStructVariant = Compound<'s>;

    fn is_human_readable(&self) -> bool {
        false
    }

    fn serialize_bool(self, b: bool) -> Result<(), Error> {
        self.out.push(if b { 0xc3 } else { 0xc2 });
        Ok(())
    }
    fn serialize_i8(self, n: i8) -> Result<(), Error> {
        self.int(i64::from(n));
        Ok(())
    }
    fn serialize_i16(self, n: i16) -> Result<(), Error> {
        self.int(i64::from(n));
        Ok(())
    }
    fn serialize_i32(self, n: i32) -> Result<(), Error> {
        self.int(i64::from(n));
        Ok(())
    }
    fn serialize_i64(self, n: i64) -> Result<(), Error> {
        self.int(n);
        Ok(())
    }
    fn serialize_u8(self, n: u8) -> Result<(), Error> {
        self.uint(u64::from(n));
        Ok(())
    }
    fn serialize_u16(self, n: u16) -> Result<(), Error> {
        self.uint(u64::from(n));
        Ok(())
    }
    fn serialize_u32(self, n: u32) -> Result<(), Error> {
        self.uint(u64::from(n));
        Ok(())
    }
    fn serialize_u64(self, n: u64) -> Result<(), Error> {
        self.uint(n);
        Ok(())
    }
    fn serialize_f32(self, n: f32) -> Result<(), Error> {
        self.float(f64::from(n));
        Ok(())
    }
    fn serialize_f64(self, n: f64) -> Result<(), Error> {
        self.float(n);
        Ok(())
    }
    fn serialize_char(self, c: char) -> Result<(), Error> {
        self.str(c.encode_utf8(&mut [0; 4]))
    }
    fn serialize_str(self, s: &str) -> Result<(), Error> {
        self.str(s)
    }
    fn serialize_bytes(self, bytes: &[u8]) -> Result<(), Error> {
        if std::mem::take(&mut self.bigint) {
            self.ext(BIGINT_EXTENSION, bytes)
        } else {
            self.bin(bytes)
        }
    }
    fn serialize_none(self) -> Result<(), Error> {
        self.out.push(0xc0);
        Ok(())
    }
    fn serialize_some<T: Serialize + ?Sized>(self, value: &T) -> Result<(), Error> {
        value.serialize(self)
    }
    fn serialize_unit(self) -> Result<(), Error> {
        self.out.push(0xc0);
        Ok(())
    }
    fn serialize_unit_struct(self, _name: &'static str) -> Result<(), Error> {
        self.out.push(0xc0);
        Ok(())
    }
    fn serialize_unit_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
    ) -> Result<(), Error> {
        self.str(variant)
    }
    fn serialize_newtype_struct<T: Serialize + ?Sized>(
        self,
        name: &'static str,
        value: &T,
    ) -> Result<(), Error> {
        self.bigint = name == BIGINT;
        value.serialize(&mut *self)?;
        if std::mem::take(&mut self.bigint) {
            return error("A BigInt must be written as its extension bytes");
        }
        Ok(())
    }
    fn serialize_newtype_variant<T: Serialize + ?Sized>(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
        value: &T,
    ) -> Result<(), Error> {
        self.variant(variant)?;
        value.serialize(self)
    }
    fn serialize_seq(self, len: Option<usize>) -> Result<Compound<'s>, Error> {
        self.container(Container::Array, len)
    }
    fn serialize_tuple(self, len: usize) -> Result<Compound<'s>, Error> {
        self.container(Container::Array, Some(len))
    }
    fn serialize_tuple_struct(
        self,
        _name: &'static str,
        len: usize,
    ) -> Result<Compound<'s>, Error> {
        self.container(Container::Array, Some(len))
    }
    fn serialize_tuple_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
        len: usize,
    ) -> Result<Compound<'s>, Error> {
        self.variant(variant)?;
        self.container(Container::Array, Some(len))
    }
    fn serialize_map(self, len: Option<usize>) -> Result<Compound<'s>, Error> {
        self.container(Container::Map, len)
    }
    fn serialize_struct(self, _name: &'static str, len: usize) -> Result<Compound<'s>, Error> {
        self.container(Container::Map, Some(len))
    }
    fn serialize_struct_variant(
        self,
        _name: &'static str,
        _index: u32,
        variant: &'static str,
        len: usize,
    ) -> Result<Compound<'s>, Error> {
        self.variant(variant)?;
        self.container(Container::Map, Some(len))
    }
}

impl ser::SerializeSeq for Compound<'_> {
    type Ok = ();
    type Error = Error;
    fn serialize_element<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), Error> {
        self.element(value)
    }
    fn end(self) -> Result<(), Error> {
        Compound::end(self)
    }
}

impl ser::SerializeTuple for Compound<'_> {
    type Ok = ();
    type Error = Error;
    fn serialize_element<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), Error> {
        self.element(value)
    }
    fn end(self) -> Result<(), Error> {
        Compound::end(self)
    }
}

impl ser::SerializeTupleStruct for Compound<'_> {
    type Ok = ();
    type Error = Error;
    fn serialize_field<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), Error> {
        self.element(value)
    }
    fn end(self) -> Result<(), Error> {
        Compound::end(self)
    }
}

impl ser::SerializeTupleVariant for Compound<'_> {
    type Ok = ();
    type Error = Error;
    fn serialize_field<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), Error> {
        self.element(value)
    }
    fn end(self) -> Result<(), Error> {
        Compound::end(self)
    }
}

impl ser::SerializeMap for Compound<'_> {
    type Ok = ();
    type Error = Error;
    fn serialize_key<T: Serialize + ?Sized>(&mut self, key: &T) -> Result<(), Error> {
        self.element(key)
    }
    fn serialize_value<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), Error> {
        value.serialize(&mut self.ser)
    }
    fn end(self) -> Result<(), Error> {
        Compound::end(self)
    }
}

impl ser::SerializeStruct for Compound<'_> {
    type Ok = ();
    type Error = Error;
    fn serialize_field<T: Serialize + ?Sized>(
        &mut self,
        key: &'static str,
        value: &T,
    ) -> Result<(), Error> {
        self.element(key)?;
        value.serialize(&mut self.ser)
    }
    fn end(self) -> Result<(), Error> {
        Compound::end(self)
    }
}

impl ser::SerializeStructVariant for Compound<'_> {
    type Ok = ();
    type Error = Error;
    fn serialize_field<T: Serialize + ?Sized>(
        &mut self,
        key: &'static str,
        value: &T,
    ) -> Result<(), Error> {
        self.element(key)?;
        value.serialize(&mut self.ser)
    }
    fn end(self) -> Result<(), Error> {
        Compound::end(self)
    }
}

/// A top-level field of a map payload, read without decoding the rest.
#[derive(Debug, PartialEq)]
pub enum Field {
    /// The payload is not a map, or the map has no such key.
    Missing,
    /// Present but falsy as JS reads it: nil, false, 0, NaN or "".
    Falsy,
    /// A non-empty string.
    String(String),
    /// Any other truthy value.
    Truthy,
}

/// Finds top-level fields in one pass, skipping over every value, so probing
/// a project graph response does not build it.
pub fn top_level_fields<const N: usize>(
    payload: &[u8],
    names: [&str; N],
) -> io::Result<[Field; N]> {
    let Some((&MESSAGE_PACK_MARKER, rest)) = payload.split_first() else {
        return Err(invalid(
            "Not a MessagePack payload: it does not begin with the MessagePack marker",
        ));
    };
    let mut scanner = Scanner {
        bytes: rest,
        pos: 0,
        literals: Vec::new(),
    };
    let mut found = [None; N];
    if let Some(entries) = scanner.map_len()? {
        for _ in 0..entries {
            let key = scanner.key()?;
            if let Some(i) = names.iter().position(|name| name.as_bytes() == key) {
                found[i] = Some(scanner.pos);
            }
            scanner.skip_value()?;
        }
    }
    // A reference only names an earlier literal, so the finished table
    // resolves it as the table at that point would have.
    let mut fields = [const { Field::Missing }; N];
    for (field, pos) in fields.iter_mut().zip(found) {
        if let Some(pos) = pos {
            scanner.pos = pos;
            *field = scanner.field()?;
        }
    }
    Ok(fields)
}

/// Walks a payload, remembering where each string literal sits so a
/// reference can be resolved without copying.
struct Scanner<'a> {
    bytes: &'a [u8],
    pos: usize,
    literals: Vec<(usize, usize)>,
}

impl<'a> Scanner<'a> {
    fn take(&mut self, n: usize) -> io::Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|end| *end <= self.bytes.len())
            .ok_or_else(|| invalid("MessagePack payload ended early"))?;
        let bytes = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(bytes)
    }

    fn byte(&mut self) -> io::Result<u8> {
        Ok(self.take(1)?[0])
    }

    fn uint(&mut self, n: usize) -> io::Result<usize> {
        Ok(self
            .take(n)?
            .iter()
            .fold(0usize, |acc, b| (acc << 8) | usize::from(*b)))
    }

    fn map_len(&mut self) -> io::Result<Option<usize>> {
        match self.byte()? {
            b @ 0x80..=0x8f => Ok(Some(usize::from(b & 0x0f))),
            0xde => Ok(Some(self.uint(2)?)),
            0xdf => Ok(Some(self.uint(4)?)),
            _ => Ok(None),
        }
    }

    fn literal(&mut self, len: usize) -> io::Result<&'a [u8]> {
        let start = self.pos;
        let bytes = self.take(len)?;
        self.literals.push((start, len));
        Ok(bytes)
    }

    fn reference(&mut self, len: usize) -> io::Result<&'a [u8]> {
        let index = self.uint(len)?;
        let &(start, len) = self.literals.get(index).ok_or_else(|| {
            invalid("MessagePack string reference points past the strings read so far")
        })?;
        Ok(&self.bytes[start..start + len])
    }

    /// A string at the cursor, literal or reference; `None` for anything else,
    /// which is left unread.
    fn string(&mut self) -> io::Result<Option<&'a [u8]>> {
        let at = self.pos;
        let len = match self.byte()? {
            b @ 0xa0..=0xbf => return self.literal(usize::from(b & 0x1f)).map(Some),
            0xd9 => {
                return {
                    let n = self.uint(1)?;
                    self.literal(n).map(Some)
                };
            }
            0xda => {
                return {
                    let n = self.uint(2)?;
                    self.literal(n).map(Some)
                };
            }
            0xdb => {
                return {
                    let n = self.uint(4)?;
                    self.literal(n).map(Some)
                };
            }
            0xd4 => 1,
            0xd5 => 2,
            0xd6 => 4,
            _ => 0,
        };
        if len > 0 && self.take(1)?[0] as i8 == STRING_REF_EXTENSION {
            return self.reference(len).map(Some);
        }
        self.pos = at;
        Ok(None)
    }

    fn key(&mut self) -> io::Result<&'a [u8]> {
        self.string()?
            .ok_or_else(|| invalid("MessagePack map keys must be strings"))
    }

    fn field(&mut self) -> io::Result<Field> {
        if let Some(s) = self.string()? {
            return Ok(if s.is_empty() {
                Field::Falsy
            } else {
                Field::String(String::from_utf8_lossy(s).into_owned())
            });
        }
        let falsy = match self.byte()? {
            0xc0 | 0xc2 | 0x00 => true,
            0xcc..=0xd3 => {
                let width = 1usize << (self.bytes[self.pos - 1] & 0x03);
                self.take(width)?.iter().all(|b| *b == 0)
            }
            0xca => {
                let f = f32::from_be_bytes(self.take(4)?.try_into().unwrap_or_default());
                f == 0.0 || f.is_nan()
            }
            0xcb => {
                let f = f64::from_be_bytes(self.take(8)?.try_into().unwrap_or_default());
                f == 0.0 || f.is_nan()
            }
            0xc7 => {
                let n = self.uint(1)?;
                let ext = self.take(
                    n.checked_add(1)
                        .ok_or_else(|| invalid("MessagePack length overflows"))?,
                )?;
                // 0n: the sign byte, then words that are all zero.
                ext[0] as i8 == BIGINT_EXTENSION
                    && ext.len() > 2
                    && ext[2..].iter().all(|b| *b == 0)
            }
            _ => false,
        };
        Ok(if falsy { Field::Falsy } else { Field::Truthy })
    }

    /// Skips one value, nested values included, without allocating.
    fn skip_value(&mut self) -> io::Result<()> {
        let mut remaining: u64 = 1;
        while remaining > 0 {
            remaining -= 1;
            let b = self.byte()?;
            let children = match b {
                0x00..=0x7f | 0xe0..=0xff | 0xc0 | 0xc2 | 0xc3 => 0,
                0x80..=0x8f => 2 * u64::from(b & 0x0f),
                0x90..=0x9f => u64::from(b & 0x0f),
                0xa0..=0xbf => {
                    self.literal(usize::from(b & 0x1f))?;
                    0
                }
                0xd9..=0xdb => {
                    let n = self.uint(1 << (b - 0xd9))?;
                    self.literal(n)?;
                    0
                }
                0xc4..=0xc6 => {
                    let n = self.uint(1 << (b - 0xc4))?;
                    self.take(n)?;
                    0
                }
                0xc7..=0xc9 => {
                    let n = self.uint(1 << (b - 0xc7))?;
                    self.take(
                        n.checked_add(1)
                            .ok_or_else(|| invalid("MessagePack length overflows"))?,
                    )?;
                    0
                }
                0xd4..=0xd8 => {
                    self.take(1 + (1 << (b - 0xd4)))?;
                    0
                }
                0xca => {
                    self.take(4)?;
                    0
                }
                0xcb => {
                    self.take(8)?;
                    0
                }
                0xcc..=0xcf => {
                    self.take(1 << (b - 0xcc))?;
                    0
                }
                0xd0..=0xd3 => {
                    self.take(1 << (b - 0xd0))?;
                    0
                }
                0xdc => self.uint(2)? as u64,
                0xdd => self.uint(4)? as u64,
                0xde => 2 * self.uint(2)? as u64,
                0xdf => 2 * self.uint(4)? as u64,
                _ => return Err(invalid(format!("Invalid MessagePack byte 0x{b:02x}"))),
            };
            remaining += children;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::ipc::value::DaemonValue;

    fn decode(payload: &[u8], max_expanded: Option<u64>) -> Result<DaemonValue, Error> {
        deserialize(payload, max_expanded)
    }

    fn marked(bytes: &[u8]) -> Vec<u8> {
        let mut out = vec![MESSAGE_PACK_MARKER];
        out.extend_from_slice(bytes);
        out
    }

    #[test]
    fn round_trips_a_marked_payload() {
        let value: DaemonValue =
            serde_json::from_str(r#"{"a":1,"b":[1.5,null,"x",true]}"#).unwrap();
        let bigint = DaemonValue::BigInt {
            negative: true,
            words: vec![u64::MAX, 1],
        };
        let value = DaemonValue::Array(vec![value, bigint]);
        assert_eq!(decode(&encode(&value).unwrap(), None).unwrap(), value);
    }

    #[test]
    fn resolves_string_references_in_encoding_order() {
        // {"name": "a", "list": ["name", "a"]}, writing each repeat as a reference.
        let payload = marked(&[
            0x82, 0xa4, b'n', b'a', b'm', b'e', 0xa1, b'a', 0xa4, b'l', b'i', b's', b't', 0x92,
            0xd4, 0x02, 0x00, 0xd5, 0x02, 0x00, 0x01,
        ]);
        let value: serde_json::Value = deserialize(&payload, None).unwrap();
        assert_eq!(
            value,
            serde_json::json!({ "name": "a", "list": ["name", "a"] })
        );
    }

    /// Bytes `encodeMessagePack` in `utils/message-pack.ts` writes for the value
    /// `reads_what_the_js_encoder_writes` expects. `message-pack.spec.ts` pins
    /// the same bytes, so a change to either side fails a test.
    fn js_payload() -> Vec<u8> {
        let hex = [
            "c186a56e6f64657382a361707082a46e616d65d40201a4726f6f74a861707073",
            "2f617070a36c696282d40202d40205d40203d40204a46465707392d40201d402",
            "05aa636f6d70757465644174cf0000010000000000a5726174696fcb3fe00000",
            "00000000a473697a65c70901000700000000000000a56c6162656ca5636166c3",
            "a9",
        ]
        .concat();
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn reads_what_the_js_encoder_writes() {
        let payload = js_payload();

        let value = decode(&payload, None).unwrap();
        let expected: DaemonValue = serde_json::from_value(serde_json::json!({
            "nodes": {
                "app": { "name": "app", "root": "apps/app" },
                "lib": { "name": "lib", "root": "apps/app" },
            },
            "deps": ["app", "lib"],
            "computedAt": 1u64 << 40,
            "ratio": 0.5,
            "size": null,
            "label": "café",
        }))
        .unwrap();
        let DaemonValue::Object(mut expected) = expected else {
            unreachable!()
        };
        expected.insert(
            "size".into(),
            DaemonValue::BigInt {
                negative: false,
                words: vec![7],
            },
        );
        assert_eq!(value, DaemonValue::Object(expected));
    }

    fn one(fields: io::Result<[Field; 1]>) -> Field {
        let [field] = fields.unwrap();
        field
    }

    #[test]
    fn finds_both_fields_in_one_pass() {
        let payload = encode(
            &serde_json::from_str::<DaemonValue>(
                r#"{"type":"EMIT_LOG","nodes":{"a":[1,2]},"error":"boom"}"#,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            top_level_fields(&payload, ["type", "error", "missing"]).unwrap(),
            [
                Field::String("EMIT_LOG".into()),
                Field::String("boom".into()),
                Field::Missing
            ]
        );
    }

    #[test]
    fn finds_a_top_level_field_without_decoding_the_rest() {
        let payload = js_payload();
        // Skips nested maps, references, a uint64, a float and a BigInt first.
        assert_eq!(
            one(top_level_fields(&payload, ["label"])),
            Field::String("café".into())
        );
        assert_eq!(one(top_level_fields(&payload, ["nodes"])), Field::Truthy);
        assert_eq!(one(top_level_fields(&payload, ["missing"])), Field::Missing);
        assert_eq!(
            one(top_level_fields(
                &encode(&DaemonValue::Array(vec![DaemonValue::Number(1.0)])).unwrap(),
                ["x"]
            )),
            Field::Missing
        );
    }

    #[test]
    fn reads_a_top_level_field_whose_key_is_a_reference() {
        // {"type": "type"} written as ["type", {ref 0: "x"}] cannot express a
        // repeated key, so repeat the value as the later key instead.
        let payload = marked(&[
            0x82, 0xa1, b'a', 0xa4, b't', b'y', b'p', b'e', 0xd4, 0x02, 0x01, 0xa1, b'x',
        ]);
        assert_eq!(
            one(top_level_fields(&payload, ["type"])),
            Field::String("x".into())
        );
    }

    #[test]
    fn reads_falsy_fields_as_js_does() {
        let mut zero_bigint = vec![0xc7, 9, 0x01, 0];
        zero_bigint.extend_from_slice(&0u64.to_le_bytes());
        for value in [
            vec![0xc0],
            vec![0xc2],
            vec![0x00],
            vec![0xcd, 0, 0],
            vec![0xcb, 0, 0, 0, 0, 0, 0, 0, 0],
            vec![0xa0],
            zero_bigint,
        ] {
            let mut payload = vec![0x81, 0xa1, b'e'];
            payload.extend_from_slice(&value);
            assert_eq!(
                one(top_level_fields(&marked(&payload), ["e"])),
                Field::Falsy,
                "{value:02x?}"
            );
        }
        for value in [vec![0x01], vec![0xff], vec![0x80], vec![0x90], vec![0xc3]] {
            let mut payload = vec![0x81, 0xa1, b'e'];
            payload.extend_from_slice(&value);
            assert_eq!(
                one(top_level_fields(&marked(&payload), ["e"])),
                Field::Truthy,
                "{value:02x?}"
            );
        }
    }

    #[test]
    fn caps_how_far_references_expand() {
        // ["abcdef", ref 0, ref 0]: two references add 12 bytes.
        let payload = marked(&[
            0x93, 0xa6, b'a', b'b', b'c', b'd', b'e', b'f', 0xd4, 0x02, 0x00, 0xd4, 0x02, 0x00,
        ]);
        assert!(decode(&payload, Some(12)).is_ok());
        assert!(decode(&payload, Some(11)).is_err());
        assert!(decode(&payload, None).is_ok());
    }

    #[test]
    fn reads_a_bigint_of_any_width() {
        let mut negative = vec![0xc7, 9, 0x01, 1];
        negative.extend_from_slice(&5u64.to_le_bytes());
        assert_eq!(
            decode(&marked(&negative), None).unwrap(),
            DaemonValue::BigInt {
                negative: true,
                words: vec![5]
            }
        );

        let mut wide = vec![0xc7, 17, 0x01, 0];
        wide.extend_from_slice(&1u64.to_le_bytes());
        wide.extend_from_slice(&1u64.to_le_bytes());
        assert_eq!(
            decode(&marked(&wide), None).unwrap(),
            DaemonValue::BigInt {
                negative: false,
                words: vec![1, 1]
            }
        );
    }

    #[test]
    fn refuses_malformed_payloads() {
        assert!(decode(br#"{"a":1}"#, None).is_err());
        assert!(decode(&[], None).is_err());
        assert!(
            decode(&marked(&[0xc0, 0xc0]), None).is_err(),
            "trailing bytes"
        );
        assert!(
            decode(&marked(&[0xd4, 0x02, 0x00]), None).is_err(),
            "reference past the strings read"
        );
        assert!(
            decode(&marked(&[0xd4, 0x09, 0x00]), None).is_err(),
            "unknown extension"
        );
    }

    #[test]
    fn writes_a_payload_as_the_js_encoder_does() {
        let value = decode(&js_payload(), None).unwrap();
        assert_eq!(encode(&value).unwrap(), js_payload());
    }

    #[test]
    fn numbers_the_long_strings_it_stops_tracking() {
        let unique: Vec<String> = (0..LONG_STRING_WINDOW)
            .map(|i| format!("libs/project-{i}/src/a-file.ts"))
            .collect();
        let long = "libs/a-path-longer-than-sixteen-bytes";
        let mut value: Vec<&str> = unique.iter().map(String::as_str).collect();
        value.extend([long, "x", long, "x"]);
        let payload = encode(&value).unwrap();
        assert_eq!(
            payload
                .windows(long.len())
                .filter(|w| *w == long.as_bytes())
                .count(),
            2
        );
        assert_eq!(deserialize::<Vec<String>>(&payload, None).unwrap(), value);
    }

    #[test]
    fn references_a_repeated_long_string() {
        let long = "libs/a-path-longer-than-sixteen-bytes";
        let payload = encode(&[long, long]).unwrap();
        assert_eq!(
            payload
                .windows(long.len())
                .filter(|w| *w == long.as_bytes())
                .count(),
            1
        );
    }

    #[test]
    fn writes_a_fragment_without_references() {
        let mut out = vec![];
        write(&mut out, &["a", "a"]).unwrap();
        assert_eq!(out, [0x92, 0xa1, b'a', 0xa1, b'a']);
    }

    #[test]
    fn writes_numbers_as_the_js_encoder_does() {
        assert_eq!(encode(&1.0f64).unwrap(), [MESSAGE_PACK_MARKER, 0x01]);
        assert_eq!(encode(&-1i64).unwrap(), [MESSAGE_PACK_MARKER, 0xff]);
        assert_eq!(
            encode(&300u32).unwrap(),
            [MESSAGE_PACK_MARKER, 0xcd, 0x01, 0x2c]
        );
        assert_eq!(
            encode(&0.5f64).unwrap(),
            [MESSAGE_PACK_MARKER, 0xcb, 0x3f, 0xe0, 0, 0, 0, 0, 0, 0]
        );
    }

    #[test]
    fn writes_a_map_of_unknown_length() {
        #[derive(serde::Serialize, serde::Deserialize, PartialEq, Debug)]
        struct Inner {
            b: u8,
        }
        // `flatten` makes serde write a map without declaring its length.
        #[derive(serde::Serialize, serde::Deserialize, PartialEq, Debug)]
        struct Outer {
            a: String,
            #[serde(flatten)]
            inner: Inner,
        }
        let outer = Outer {
            a: "x".into(),
            inner: Inner { b: 2 },
        };
        let payload = encode(&outer).unwrap();
        assert_eq!(payload[1], 0xdf);
        assert_eq!(deserialize::<Outer>(&payload, None).unwrap(), outer);
    }

    #[test]
    fn reads_typed_values_without_an_intermediate_value() {
        #[derive(serde::Deserialize, PartialEq, Debug)]
        #[serde(rename_all = "camelCase")]
        enum Kind {
            Lib,
            App,
        }
        #[derive(serde::Deserialize, PartialEq, Debug)]
        struct Node<'a> {
            name: &'a str,
            kind: Kind,
            tags: Option<Vec<String>>,
        }
        // [{"name":"a","kind":"lib","tags":null},{"name":ref "a"... }]
        let payload = marked(&[
            0x92, 0x83, 0xa4, b'n', b'a', b'm', b'e', 0xa1, b'a', 0xa4, b'k', b'i', b'n', b'd',
            0xa3, b'l', b'i', b'b', 0xa4, b't', b'a', b'g', b's', 0xc0, 0x83, 0xd4, 0x02, 0x00,
            0xd4, 0x02, 0x01, 0xd4, 0x02, 0x02, 0xa3, b'a', b'p', b'p', 0xd4, 0x02, 0x04, 0x91,
            0xd4, 0x02, 0x03,
        ]);
        let nodes: Vec<Node> = deserialize_seed(&payload, None, PhantomData).unwrap();
        assert_eq!(
            nodes,
            [
                Node {
                    name: "a",
                    kind: Kind::Lib,
                    tags: None
                },
                Node {
                    name: "a",
                    kind: Kind::App,
                    tags: Some(vec!["lib".into()])
                },
            ]
        );
    }

    #[test]
    fn the_marker_starts_no_json_or_v8_payload() {
        assert!(!b" \t\r\n{[\"-0123456789tfn".contains(&MESSAGE_PACK_MARKER));
        assert_ne!(MESSAGE_PACK_MARKER, 0xff);
    }
}
