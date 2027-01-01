use std::collections::BTreeMap;
use std::fmt;

use serde::de::{self, DeserializeOwned, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// Tri-state wire field that preserves absence vs explicit JSON `null` vs a concrete value.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub enum OptionalNullable<T> {
    #[default]
    Absent,
    Null,
    Value(T),
}

impl<T> OptionalNullable<T> {
    pub fn is_absent(&self) -> bool {
        matches!(self, Self::Absent)
    }

    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    pub fn as_ref(&self) -> OptionalNullable<&T> {
        match self {
            Self::Absent => OptionalNullable::Absent,
            Self::Null => OptionalNullable::Null,
            Self::Value(v) => OptionalNullable::Value(v),
        }
    }

    pub fn into_option(self) -> Option<T> {
        match self {
            Self::Value(v) => Some(v),
            Self::Absent | Self::Null => None,
        }
    }
}

impl<T: Serialize> Serialize for OptionalNullable<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Absent | Self::Null => serializer.serialize_none(),
            Self::Value(value) => value.serialize(serializer),
        }
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for OptionalNullable<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        match Option::<T>::deserialize(deserializer)? {
            Some(value) => Ok(Self::Value(value)),
            None => Ok(Self::Null),
        }
    }
}

/// Serde field helpers enforcing bridge/P5 nullability, legacy defaults, and forward compatibility.
pub mod serde_helpers {
    use super::*;

    /// Matches `Schema.NullOr(T)`: key is required; explicit `null` decodes to `None`; missing key fails.
    pub fn required_nullable<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
    where
        D: Deserializer<'de>,
        T: Deserialize<'de>,
    {
        Option::<T>::deserialize(deserializer)
    }

    /// Matches `Schema.optionalKey(T)`: use with `#[serde(default, skip_serializing_if = "Option::is_none")]`.
    /// Absent key decodes to `None`; explicit `null` fails.
    pub fn optional_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
    where
        D: Deserializer<'de>,
        T: Deserialize<'de>,
    {
        T::deserialize(deserializer).map(Some)
    }

    /// Matches `Schema.optional(Schema.Literal(true))` / `Schema.optionalKey(Schema.Literal(true))`.
    /// Absent key decodes to `None`; `true` decodes to `Some(true)`; `false` and `null` fail.
    pub fn optional_true<'de, D>(deserializer: D) -> Result<Option<bool>, D::Error>
    where
        D: Deserializer<'de>,
    {
        if bool::deserialize(deserializer)? {
            Ok(Some(true))
        } else {
            Err(de::Error::custom("expected literal true"))
        }
    }

    /// Matches `Schema.optionalKey(Schema.Struct(...))` for untyped `Option<serde_json::Value>` fields.
    /// Absent key decodes to `None`; JSON objects decode to `Some(Value::Object(_))`; `null` and non-objects fail.
    pub fn optional_json_object<'de, D>(
        deserializer: D,
    ) -> Result<Option<serde_json::Value>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let map = serde_json::Map::<String, serde_json::Value>::deserialize(deserializer)?;
        Ok(Some(serde_json::Value::Object(map)))
    }

    /// Deserializes an arbitrary JSON value while rejecting duplicate object keys at every depth.
    pub fn deserialize_unique_json_value<'de, D>(
        deserializer: D,
    ) -> Result<serde_json::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct UniqueJsonVisitor;

        impl<'de> Visitor<'de> for UniqueJsonVisitor {
            type Value = serde_json::Value;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("any valid JSON value without duplicate object keys")
            }

            fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Bool(v))
            }

            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Number(v.into()))
            }

            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Number(v.into()))
            }

            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                serde_json::Number::from_f64(v)
                    .map(serde_json::Value::Number)
                    .ok_or_else(|| E::custom("non-finite float is not valid JSON"))
            }

            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(serde_json::Value::String(v.to_owned()))
            }

            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(serde_json::Value::String(v))
            }

            fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Null)
            }

            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(serde_json::Value::Null)
            }

            fn visit_some<D2: Deserializer<'de>>(self, d: D2) -> Result<Self::Value, D2::Error> {
                deserialize_unique_json_value(d)
            }

            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut out = Vec::new();
                while let Some(elem) = seq.next_element_seed(UniqueJsonSeed)? {
                    out.push(elem);
                }
                Ok(serde_json::Value::Array(out))
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = serde_json::Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    if out.contains_key(&key) {
                        return Err(de::Error::custom(format!("duplicate key `{key}`")));
                    }
                    let val = map.next_value_seed(UniqueJsonSeed)?;
                    out.insert(key, val);
                }
                Ok(serde_json::Value::Object(out))
            }
        }

        struct UniqueJsonSeed;

        impl<'de> de::DeserializeSeed<'de> for UniqueJsonSeed {
            type Value = serde_json::Value;

            fn deserialize<D2: Deserializer<'de>>(
                self,
                deserializer: D2,
            ) -> Result<Self::Value, D2::Error> {
                deserializer.deserialize_any(UniqueJsonVisitor)
            }
        }

        deserializer.deserialize_any(UniqueJsonVisitor)
    }

    /// Matches `ForwardCompatibleOptional(T)`: unreadable or unknown values decode to `None` and omit on encode.
    pub fn forward_compatible_optional<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
    where
        D: Deserializer<'de>,
        T: DeserializeOwned,
    {
        let raw = serde_json::Value::deserialize(deserializer)?;
        Ok(serde_json::from_value::<T>(raw).ok())
    }

    /// Matches `ForwardCompatibleArray(T)`: drops elements that fail `T` decoding instead of failing the array.
    pub fn forward_compatible_vec<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
    where
        D: Deserializer<'de>,
        T: DeserializeOwned,
    {
        let items = Vec::<serde_json::Value>::deserialize(deserializer)?;
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            if let Ok(decoded) = serde_json::from_value::<T>(item) {
                out.push(decoded);
            }
        }
        Ok(out)
    }

    /// Optional `ForwardCompatibleArray(T)` that keeps absent vs present array while dropping unreadable entries.
    pub fn optional_forward_compatible_vec<'de, D, T>(
        deserializer: D,
    ) -> Result<Option<Vec<T>>, D::Error>
    where
        D: Deserializer<'de>,
        T: DeserializeOwned,
    {
        forward_compatible_vec(deserializer).map(Some)
    }

    pub fn default_false() -> bool {
        false
    }

    pub fn default_null<T>() -> Option<T> {
        None
    }

    pub fn default_empty_vec<T>() -> Vec<T> {
        Vec::new()
    }
}

/// Returns true if `c` matches ECMAScript `String.prototype.trim()` / `\s` (exact 25 code points, excluding U+0085).
pub fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// Trims leading and trailing characters matching ECMAScript `String.prototype.trim()`.
pub fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

/// Trims leading and trailing JS whitespace while keeping a single trailing backslash-escaped space,
/// matching `baseSchemas.ts:trimUnescapedCliArgEdges`.
pub fn trim_unescaped_cli_arg_edges(value: &str) -> &str {
    let start = value.trim_start_matches(is_js_whitespace);
    let trimmed = start.trim_end_matches(is_js_whitespace);
    if trimmed.len() < start.len() && trimmed.ends_with('\\') {
        let next_len = start[trimmed.len()..]
            .chars()
            .next()
            .map_or(0, char::len_utf8);
        &start[..trimmed.len() + next_len]
    } else {
        trimmed
    }
}

/// Compares two strings in JavaScript UTF-16 code-unit order (`a < b` in JS).
pub fn cmp_js_utf16(left: &str, right: &str) -> std::cmp::Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

/// Returns the JavaScript `String.prototype.length` (UTF-16 code unit count).
pub fn js_utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// Validates a dashed hexadecimal UUID matching Effect `Schema.isUUID(version)`.
pub fn is_valid_uuid(value: &str, version: Option<u8>) -> bool {
    if !value.is_ascii() || value.len() != 36 {
        return false;
    }
    let b = value.as_bytes();
    if b[8] != b'-' || b[13] != b'-' || b[18] != b'-' || b[23] != b'-' {
        return false;
    }
    for (i, &ch) in b.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            continue;
        }
        if !ch.is_ascii_hexdigit() {
            return false;
        }
    }
    let is_nil = b
        .iter()
        .enumerate()
        .all(|(i, &c)| matches!(i, 8 | 13 | 18 | 23) || c == b'0');
    let is_max = b
        .iter()
        .enumerate()
        .all(|(i, &c)| matches!(i, 8 | 13 | 18 | 23) || c == b'f' || c == b'F');
    match version {
        None => {
            if is_nil || is_max {
                return true;
            }
            let ver_ok = (b'1'..=b'8').contains(&b[14]);
            let var_ok = matches!(b[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B');
            ver_ok && var_ok
        }
        Some(v) if (1..=8).contains(&v) => {
            let expected_ver = b'0' + v;
            let var_ok = matches!(b[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B');
            b[14] == expected_ver && var_ok
        }
        Some(_) => false,
    }
}

/// CLI argument string trimmed at its edges while preserving a trailing backslash-escaped space (`CliArgsString.check(isNonBlank)`).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct CliArgsNonBlankString(String);

impl CliArgsNonBlankString {
    pub fn new(value: impl AsRef<str>) -> Result<Self, &'static str> {
        let trimmed = trim_unescaped_cli_arg_edges(value.as_ref());
        if js_trim(trimmed).is_empty() {
            return Err("expected a non-blank CLI argument string");
        }
        Ok(Self(trimmed.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_inner(self) -> String {
        self.0
    }
}

impl<'de> Deserialize<'de> for CliArgsNonBlankString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Returns true if trimming with ECMAScript semantics would alter `value`.
pub fn has_js_edge_whitespace(value: &str) -> bool {
    js_trim(value).len() != value.len()
}

/// Matches `baseSchemas.ts:trimAsciiWhitespace` (keeps Unicode spaces like U+00A0 in Git refs).
pub fn trim_ascii_whitespace(value: &str) -> &str {
    let bytes = value.as_bytes();
    let mut start = 0;
    let mut end = bytes.len();
    while start < end && is_ascii_ws(bytes[start]) {
        start += 1;
    }
    while end > start && is_ascii_ws(bytes[end - 1]) {
        end -= 1;
    }
    &value[start..end]
}

fn is_ascii_ws(b: u8) -> bool {
    b == 0x20 || (0x09..=0x0d).contains(&b)
}

pub fn has_no_control_chars(value: &str) -> bool {
    !value
        .bytes()
        .any(|b| b <= 0x1f || b == 0x7f)
}

pub fn has_no_unicode_control_chars(value: &str) -> bool {
    !value.chars().any(char::is_control)
}

pub fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_git_sha(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64)
        && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_provider_slug(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphabetic()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

pub fn is_valid_secret_provider_slug(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

pub fn is_valid_env_var_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

pub fn is_valid_source_control_provider_kind(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

pub fn is_valid_plan_thread_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && !value.contains("..")
}

pub fn is_valid_model_role_id(value: &str) -> bool {
    if matches!(value, "proto" | "constructor" | "prototype") {
        return false;
    }
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
}

/// Normalized non-root absolute POSIX path without traversal segments or trailing slash.
pub fn is_valid_canonical_posix_path(value: &str) -> bool {
    if value.len() <= 1
        || value.len() > 4_096
        || has_js_edge_whitespace(value)
        || !has_no_control_chars(value)
        || !value.starts_with('/')
        || value.ends_with('/')
        || value.contains('\\')
        || value.contains("//")
    {
        return false;
    }
    !value
        .split('/')
        .any(|segment| segment == "." || segment == "..")
}

/// Normalized relative path inside a checkout (no leading `/`, no `..`, no backslashes).
pub fn is_valid_relative_grant_path(value: &str) -> bool {
    if value.is_empty()
        || value.len() > 4_096
        || has_js_edge_whitespace(value)
        || !has_no_control_chars(value)
        || value.starts_with('/')
        || value.ends_with('/')
        || value.contains('\\')
        || value.contains("//")
    {
        return false;
    }
    !value
        .split('/')
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
}

fn days_in_utc_month(year: i32, month: u32) -> u32 {
    match month {
        2 => {
            let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
            if leap { 29 } else { 28 }
        }
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Parses a strict ISO-8601 timestamp with timezone (`Z` or `±HH:MM`) into UTC Unix milliseconds.
pub fn parse_iso_datetime_utc_ms(value: &str) -> Option<i128> {
    if !value.is_ascii() {
        return None;
    }
    let bytes = value.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i32 = parse_ascii_digits(&value[0..4])?;
    let month: u32 = parse_ascii_digits(&value[5..7])?;
    let day: u32 = parse_ascii_digits(&value[8..10])?;
    let hour: u32 = parse_ascii_digits(&value[11..13])?;
    let minute: u32 = parse_ascii_digits(&value[14..16])?;
    let second: u32 = parse_ascii_digits(&value[17..19])?;

    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_utc_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }

    let mut pos = 19;
    let mut millis: i128 = 0;
    if pos < bytes.len() && bytes[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        let frac_len = pos - frac_start;
        if !(1..=9).contains(&frac_len) {
            return None;
        }
        let frac = &value[frac_start..pos];
        let mut ms_digits = [b'0'; 3];
        for (i, b) in frac.bytes().take(3).enumerate() {
            ms_digits[i] = b;
        }
        millis = std::str::from_utf8(&ms_digits).ok()?.parse::<i128>().ok()?;
    }

    let tz = &value[pos..];
    let offset_seconds: i128 = if tz == "Z" {
        0
    } else if tz.len() == 6 && (tz.as_bytes()[0] == b'+' || tz.as_bytes()[0] == b'-') && tz.as_bytes()[3] == b':' {
        let sign: i128 = if tz.as_bytes()[0] == b'+' { 1 } else { -1 };
        let tz_hour: u32 = parse_ascii_digits(&tz[1..3])?;
        let tz_minute: u32 = parse_ascii_digits(&tz[4..6])?;
        if tz_hour > 23 || tz_minute > 59 {
            return None;
        }
        sign * ((tz_hour as i128) * 3600 + (tz_minute as i128) * 60)
    } else {
        return None;
    };

    let days = days_from_civil(year as i64, month, day) as i128;
    let local_seconds =
        days * 86_400 + (hour as i128) * 3600 + (minute as i128) * 60 + (second as i128);
    let utc_seconds = local_seconds - offset_seconds;
    Some(utc_seconds * 1_000 + millis)
}

pub fn is_valid_iso_datetime(value: &str) -> bool {
    parse_iso_datetime_utc_ms(value).is_some()
}

fn parse_ascii_digits<T: std::str::FromStr>(s: &str) -> Option<T> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<T>().ok()
}

/// Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// String that trims JS whitespace on decode and rejects blank strings.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct TrimmedNonEmptyString(String);

impl TrimmedNonEmptyString {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        let trimmed = js_trim(&raw);
        if trimmed.is_empty() {
            return Err("expected a non-blank string");
        }
        if trimmed.len() == raw.len() {
            Ok(Self(raw))
        } else {
            Ok(Self(trimmed.to_owned()))
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_inner(self) -> String {
        self.0
    }
}

impl AsRef<str> for TrimmedNonEmptyString {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for TrimmedNonEmptyString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl TryFrom<String> for TrimmedNonEmptyString {
    type Error = &'static str;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl<'de> Deserialize<'de> for TrimmedNonEmptyString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Non-empty string that rejects leading/trailing whitespace (no whitespace-altering trimming).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct StrictNonEmptyString(String);

impl StrictNonEmptyString {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if raw.is_empty() {
            return Err("expected a non-empty string");
        }
        if has_js_edge_whitespace(&raw) {
            return Err("string must not have leading or trailing whitespace");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_inner(self) -> String {
        self.0
    }
}

impl AsRef<str> for StrictNonEmptyString {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for StrictNonEmptyString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl TryFrom<String> for StrictNonEmptyString {
    type Error = &'static str;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl<'de> Deserialize<'de> for StrictNonEmptyString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Single-line strict identifier: non-empty, no edge whitespace, no ASCII control chars.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct StrictSingleLineId(String);

impl StrictSingleLineId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if raw.is_empty() {
            return Err("expected a non-empty identifier");
        }
        if has_js_edge_whitespace(&raw) {
            return Err("identifier must not have leading or trailing whitespace");
        }
        if !has_no_control_chars(&raw) {
            return Err("identifier must not contain ASCII control characters");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_inner(self) -> String {
        self.0
    }
}

impl AsRef<str> for StrictSingleLineId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for StrictSingleLineId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl TryFrom<String> for StrictSingleLineId {
    type Error = &'static str;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl<'de> Deserialize<'de> for StrictSingleLineId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Git ref name: trims ASCII whitespace only and preserves Unicode whitespace like U+00A0.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct GitRefName(String);

impl GitRefName {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        let trimmed = trim_ascii_whitespace(&raw);
        if trimmed.is_empty() {
            return Err("expected a non-blank git ref name");
        }
        if trimmed.len() == raw.len() {
            Ok(Self(raw))
        } else {
            Ok(Self(trimmed.to_owned()))
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for GitRefName {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for GitRefName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for GitRefName {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Bridge ISO-8601 timestamp string (validated non-empty ISO-8601 date-time with timezone).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct IsoDateTime(String);

impl IsoDateTime {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_iso_datetime(&raw) {
            return Err("expected a valid ISO-8601 date-time string with timezone");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn utc_ms(&self) -> i128 {
        parse_iso_datetime_utc_ms(&self.0).expect("validated ISO-8601 datetime")
    }
}

impl AsRef<str> for IsoDateTime {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for IsoDateTime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for IsoDateTime {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// 64-character lowercase hexadecimal SHA-256 digest.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct Sha256Hex(String);

impl Sha256Hex {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_sha256_hex(&raw) {
            return Err("expected 64 lowercase hexadecimal characters for SHA-256");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for Sha256Hex {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Sha256Hex {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Sha256Hex {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// 40-character (SHA-1) or 64-character (SHA-256) lowercase hexadecimal Git commit SHA.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct GitCommitSha(String);

impl GitCommitSha {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_git_sha(&raw) {
            return Err("expected 40 or 64 lowercase hexadecimal characters for Git commit SHA");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for GitCommitSha {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for GitCommitSha {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for GitCommitSha {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Canonical non-root absolute POSIX path without traversal segments or trailing slash.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct CanonicalAbsPath(String);

impl CanonicalAbsPath {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_canonical_posix_path(&raw) {
            return Err("expected a normalized non-root absolute POSIX path without traversal");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for CanonicalAbsPath {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for CanonicalAbsPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for CanonicalAbsPath {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Relative checkout path for write-scope grants (no leading `/`, no `..`, no control chars).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct RelativeGrantPath(String);

impl RelativeGrantPath {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_relative_grant_path(&raw) {
            return Err("expected a normalized relative grant path without traversal");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for RelativeGrantPath {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for RelativeGrantPath {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for RelativeGrantPath {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

macro_rules! define_trimmed_id {
    ($($name:ident),+ $(,)?) => {
        $(
            #[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
            #[serde(transparent)]
            pub struct $name(String);

            impl $name {
                pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
                    TrimmedNonEmptyString::new(value).map(|s| Self(s.into_inner()))
                }

                pub fn as_str(&self) -> &str {
                    &self.0
                }

                pub fn into_inner(self) -> String {
                    self.0
                }
            }

            impl AsRef<str> for $name {
                fn as_ref(&self) -> &str {
                    &self.0
                }
            }

            impl fmt::Display for $name {
                fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                    f.write_str(&self.0)
                }
            }

            impl TryFrom<String> for $name {
                type Error = &'static str;
                fn try_from(value: String) -> Result<Self, Self::Error> {
                    Self::new(value)
                }
            }

            impl<'de> Deserialize<'de> for $name {
                fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                    let raw = String::deserialize(deserializer)?;
                    Self::new(raw).map_err(de::Error::custom)
                }
            }
        )+
    };
}

define_trimmed_id!(
    EnvironmentId,
    ProjectId,
    ThreadId,
    ThreadGroupId,
    CommandId,
    EventId,
    MessageId,
    TurnId,
    RunId,
    RunAttemptId,
    NodeId,
    ProviderSessionId,
    ProviderThreadId,
    ProviderTurnId,
    TurnItemId,
    RuntimeRequestId,
    CheckpointId,
    CheckpointScopeId,
    ContextHandoffId,
    ContextTransferId,
    RawEventId,
    ScheduledTaskId,
    GuestShareId,
    GuestMessageId,
    AuthSessionId,
    PlanId,
    ExecutionRunId,
);

/// Device identifier (`DeviceId`: trimmed non-empty, max 256 chars).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct DeviceId(String);

impl DeviceId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let trimmed = TrimmedNonEmptyString::new(value)?.into_inner();
        if js_utf16_len(&trimmed) > 256 {
            return Err("deviceId must be at most 256 characters");
        }
        Ok(Self(trimmed))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for DeviceId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for DeviceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for DeviceId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Provider driver kind slug (`^[a-zA-Z][a-zA-Z0-9_-]*$`, max 64 chars).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct ProviderDriverKind(String);

impl ProviderDriverKind {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let trimmed = TrimmedNonEmptyString::new(value)?.into_inner();
        if !is_valid_provider_slug(&trimmed) {
            return Err("invalid provider driver kind slug");
        }
        Ok(Self(trimmed))
    }

    pub fn new_strict(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if has_js_edge_whitespace(&raw) || !is_valid_provider_slug(&raw) {
            return Err("invalid strict provider driver kind slug");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for ProviderDriverKind {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for ProviderDriverKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for ProviderDriverKind {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Provider instance identifier slug (`^[a-zA-Z][a-zA-Z0-9_-]*$`, max 64 chars).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct ProviderInstanceId(String);

impl ProviderInstanceId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let trimmed = TrimmedNonEmptyString::new(value)?.into_inner();
        if !is_valid_provider_slug(&trimmed) {
            return Err("invalid provider instance id slug");
        }
        Ok(Self(trimmed))
    }

    pub fn new_strict(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if has_js_edge_whitespace(&raw) || !is_valid_provider_slug(&raw) {
            return Err("invalid strict provider instance id slug");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for ProviderInstanceId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for ProviderInstanceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for ProviderInstanceId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Secret provider identifier (`^[a-zA-Z0-9][a-zA-Z0-9_-]*$`, max 64 chars).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct SecretProviderId(String);

impl SecretProviderId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let trimmed = TrimmedNonEmptyString::new(value)?.into_inner();
        if !is_valid_secret_provider_slug(&trimmed) {
            return Err("invalid secret provider id");
        }
        Ok(Self(trimmed))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for SecretProviderId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Source control provider kind (`^[a-z][a-z0-9-]*$`, max 64 chars).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct SourceControlProviderKind(String);

impl SourceControlProviderKind {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let trimmed = TrimmedNonEmptyString::new(value)?.into_inner();
        if !is_valid_source_control_provider_kind(&trimmed) {
            return Err("invalid source control provider kind");
        }
        Ok(Self(trimmed))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for SourceControlProviderKind {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Case-preserving plan thread ID: `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` without `..`.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct PlanThreadId(String);

impl PlanThreadId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_plan_thread_id(&raw) {
            return Err("invalid PlanThreadId");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn into_string(self) -> String {
        self.0
    }
}

impl AsRef<str> for PlanThreadId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for PlanThreadId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for PlanThreadId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Canonical model role identifier (`^[a-z][a-z0-9_]{0,63}$`, excluding reserved JS prototype keys).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct ModelRoleId(String);

impl ModelRoleId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_model_role_id(&raw) {
            return Err("invalid ModelRoleId");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl AsRef<str> for ModelRoleId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for ModelRoleId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for ModelRoleId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

/// Integer port in `1..=65535`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct PortNumber(u16);

impl PortNumber {
    pub fn new(port: u16) -> Result<Self, &'static str> {
        if port == 0 {
            Err("port must be between 1 and 65535")
        } else {
            Ok(Self(port))
        }
    }

    pub fn get(self) -> u16 {
        self.0
    }
}

impl<'de> Deserialize<'de> for PortNumber {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u16::deserialize(deserializer)?;
        Self::new(value).map_err(de::Error::custom)
    }
}

/// Positive integer (`>= 1`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(transparent)]
pub struct PositiveInt(u64);

impl PositiveInt {
    pub const fn new(value: u64) -> Result<Self, &'static str> {
        if value == 0 {
            Err("expected a positive integer (>= 1)")
        } else {
            Ok(Self(value))
        }
    }

    pub const fn get(self) -> u64 {
        self.0
    }
}

impl<'de> Deserialize<'de> for PositiveInt {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u64::deserialize(deserializer)?;
        Self::new(value).map_err(de::Error::custom)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DpopFailureReason {
    TimeWindow,
    KeyMismatch,
    RequestMismatch,
    TokenMismatch,
    Replay,
    InvalidProof,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientSurface {
    Web,
    Desktop,
    Mobile,
    Cli,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ClientOs {
    #[serde(rename = "macOS")]
    MacOs,
    #[serde(rename = "Windows")]
    Windows,
    #[serde(rename = "Linux")]
    Linux,
    #[serde(rename = "iOS")]
    Ios,
    #[serde(rename = "Android")]
    Android,
    #[serde(rename = "ChromeOS")]
    ChromeOs,
    #[serde(rename = "other")]
    Other,
    #[serde(rename = "unknown")]
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientDeviceType {
    Desktop,
    Phone,
    Tablet,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientWebDeployment {
    Hosted,
    Server,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClientConnectionMethod {
    Direct,
    Ssh,
    Relay,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum RuntimeMode {
    #[serde(rename = "approval-required")]
    ApprovalRequired,
    #[serde(rename = "auto-accept-edits")]
    AutoAcceptEdits,
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "full-access")]
    FullAccess,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderInteractionMode {
    Default,
    Plan,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProviderApprovalPolicy {
    #[serde(rename = "untrusted")]
    Untrusted,
    #[serde(rename = "on-failure")]
    OnFailure,
    #[serde(rename = "on-request")]
    OnRequest,
    #[serde(rename = "never")]
    Never,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProviderSandboxMode {
    #[serde(rename = "read-only")]
    ReadOnly,
    #[serde(rename = "workspace-write")]
    WorkspaceWrite,
    #[serde(rename = "danger-full-access")]
    DangerFullAccess,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProviderRequestKind {
    #[serde(rename = "command")]
    Command,
    #[serde(rename = "file-read")]
    FileRead,
    #[serde(rename = "file-change")]
    FileChange,
    #[serde(rename = "mcp-elicitation")]
    McpElicitation,
    #[serde(rename = "permission")]
    Permission,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProviderApprovalDecision {
    #[serde(rename = "accept")]
    Accept,
    #[serde(rename = "acceptForSession")]
    AcceptForSession,
    #[serde(rename = "acceptAlways")]
    AcceptAlways,
    #[serde(rename = "decline")]
    Decline,
    #[serde(rename = "cancel")]
    Cancel,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderApprovalFullAccessOverride {
    AskRule,
    ProviderCheck,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderApprovalOption {
    pub decision: ProviderApprovalDecision,
    pub label: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<TrimmedNonEmptyString>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderApprovalPushHookCommand {
    pub name: String,
    pub command: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderApprovalPushHooks {
    pub branch: String,
    pub files: Vec<String>,
    pub commands: Vec<ProviderApprovalPushHookCommand>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretReference {
    pub provider: SecretProviderId,
    pub reference: TrimmedNonEmptyString,
}

impl<'de> Deserialize<'de> for SecretReference {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            provider: SecretProviderId,
            reference: TrimmedNonEmptyString,
        }
        let raw = Raw::deserialize(deserializer)?;
        if js_utf16_len(raw.reference.as_str()) > 1024
            || raw.reference.as_str().contains('\r')
            || raw.reference.as_str().contains('\n')
        {
            return Err(de::Error::custom(
                "secret reference must be at most 1024 chars and single-line",
            ));
        }
        Ok(Self {
            provider: raw.provider,
            reference: raw.reference,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOptionChoice {
    pub id: TrimmedNonEmptyString,
    pub label: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<TrimmedNonEmptyString>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SelectProviderOptionRole {
    Reasoning,
    Mode,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BooleanProviderOptionRole {
    Mode,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ProviderOptionDescriptor {
    #[serde(rename_all = "camelCase")]
    Select {
        id: TrimmedNonEmptyString,
        label: TrimmedNonEmptyString,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<TrimmedNonEmptyString>,
        options: Vec<ProviderOptionChoice>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_value: Option<TrimmedNonEmptyString>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_injected_values: Option<Vec<TrimmedNonEmptyString>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<SelectProviderOptionRole>,
    },
    #[serde(rename_all = "camelCase")]
    Boolean {
        id: TrimmedNonEmptyString,
        label: TrimmedNonEmptyString,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<TrimmedNonEmptyString>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_value: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        role: Option<BooleanProviderOptionRole>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ProviderOptionSelectionValue {
    String(TrimmedNonEmptyString),
    Boolean(bool),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOptionSelection {
    pub id: TrimmedNonEmptyString,
    pub value: ProviderOptionSelectionValue,
}

/// Decodes either canonical array `[{id, value}]` or legacy object `{id: value}`, encoding as canonical array.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct ProviderOptionSelections(pub Vec<ProviderOptionSelection>);

impl<'de> Deserialize<'de> for ProviderOptionSelections {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = serde_json::Value::deserialize(deserializer)?;
        match raw {
            serde_json::Value::Array(items) => {
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    let entry: ProviderOptionSelection =
                        serde_json::from_value(item).map_err(de::Error::custom)?;
                    out.push(entry);
                }
                Ok(Self(out))
            }
            serde_json::Value::Object(map) => {
                let mut out = Vec::new();
                for (raw_key, raw_value) in map {
                    let Ok(id) = TrimmedNonEmptyString::new(raw_key) else {
                        continue;
                    };
                    match raw_value {
                        serde_json::Value::String(s) => {
                            if let Ok(trimmed) = TrimmedNonEmptyString::new(s) {
                                out.push(ProviderOptionSelection {
                                    id,
                                    value: ProviderOptionSelectionValue::String(trimmed),
                                });
                            }
                        }
                        serde_json::Value::Bool(b) => {
                            out.push(ProviderOptionSelection {
                                id,
                                value: ProviderOptionSelectionValue::Boolean(b),
                            });
                        }
                        _ => {}
                    }
                }
                Ok(Self(out))
            }
            _ => Err(de::Error::custom(
                "expected array of option selections or legacy options object",
            )),
        }
    }
}

/// Bridge `ModelSelection`: accepts legacy `provider` fallback and `options: null` / object form,
/// encoding canonically as `{ instanceId, model, options? }`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSelection {
    pub instance_id: ProviderInstanceId,
    pub model: TrimmedNonEmptyString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<ProviderOptionSelections>,
}

impl<'de> Deserialize<'de> for ModelSelection {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ModelSelectionVisitor;

        impl<'de> Visitor<'de> for ModelSelectionVisitor {
            type Value = ModelSelection;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a ModelSelection object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut instance_id: Option<serde_json::Value> = None;
                let mut provider: Option<serde_json::Value> = None;
                let mut model: Option<TrimmedNonEmptyString> = None;
                let mut options: Option<Option<ProviderOptionSelections>> = None;

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "instanceId" => {
                            if instance_id.is_some() {
                                return Err(de::Error::duplicate_field("instanceId"));
                            }
                            instance_id = Some(map.next_value()?);
                        }
                        "provider" => {
                            if provider.is_some() {
                                return Err(de::Error::duplicate_field("provider"));
                            }
                            provider = Some(map.next_value()?);
                        }
                        "model" => {
                            if model.is_some() {
                                return Err(de::Error::duplicate_field("model"));
                            }
                            model = Some(map.next_value()?);
                        }
                        "options" => {
                            if options.is_some() {
                                return Err(de::Error::duplicate_field("options"));
                            }
                            options = Some(map.next_value()?);
                        }
                        _ => {
                            let _ = map.next_value::<de::IgnoredAny>()?;
                        }
                    }
                }

                let resolved_id_val = match instance_id {
                    Some(v) => v,
                    None => match provider {
                        Some(v @ serde_json::Value::String(_)) => v,
                        _ => return Err(de::Error::missing_field("instanceId")),
                    },
                };
                let resolved_id: ProviderInstanceId =
                    serde_json::from_value(resolved_id_val).map_err(de::Error::custom)?;
                let model = model.ok_or_else(|| de::Error::missing_field("model"))?;
                let options = options.flatten();

                Ok(ModelSelection {
                    instance_id: resolved_id,
                    model,
                    options,
                })
            }
        }

        deserializer.deserialize_map(ModelSelectionVisitor)
    }
}

/// Extensible JSON bag for preserving unknown persisted fields across round-trips.
pub type ExtraFields = BTreeMap<String, serde_json::Value>;
