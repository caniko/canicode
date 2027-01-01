use std::collections::BTreeSet;

use serde::de;
use serde::{Deserialize, Deserializer, Serialize};

use crate::primitives::{
    CanonicalAbsPath, DeviceId, IsoDateTime, PositiveInt, ThreadId, TrimmedNonEmptyString,
    has_js_edge_whitespace, has_no_control_chars, is_js_whitespace, js_utf16_len, serde_helpers,
};

pub const ANDROID_SHARE_DEFAULT_SESSION_DURATION_SECONDS: u16 = 1_800;
pub const ANDROID_SHARE_MIN_SESSION_DURATION_SECONDS: u16 = 60;
pub const ANDROID_SHARE_MAX_SESSION_DURATION_SECONDS: u16 = 3_600;
pub const ANDROID_SHARE_AUTO_RENEWAL_ALLOWED: bool = false;
pub const ANDROID_SHARE_CLAIM_TIMEOUT_SECONDS: u64 = 90;
pub const ANDROID_SHARE_CLAIM_TIMEOUT_MS: i128 = 90_000;
pub const ANDROID_SHARE_MAX_ACTIVE_PER_DEVICE: u8 = 1;
pub const ANDROID_SHARE_MAX_OUTSTANDING_PER_THREAD_DEVICE: u8 = 1;
pub const ANDROID_SHARE_WRONG_ORIGIN_ACTION_LABEL: &str = "Connect via wg-home";
pub const ANDROID_SHARE_WAIT_REASON_MAX_LENGTH: usize = 256;
pub const ANDROID_SHARE_SANITIZED_REASON_MAX_LENGTH: usize = 256;

fn is_valid_peer_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && !has_js_edge_whitespace(value)
        && has_no_control_chars(value)
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_entity_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && !has_js_edge_whitespace(value)
        && has_no_control_chars(value)
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn parse_ipv4_bytes(value: &str) -> Option<[u8; 4]> {
    let mut parts = value.split('.');
    let mut out = [0u8; 4];
    for slot in &mut out {
        let seg = parts.next()?;
        if seg.is_empty()
            || seg.len() > 3
            || (seg.len() > 1 && seg.starts_with('0'))
            || !seg.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        *slot = seg.parse::<u8>().ok()?;
    }
    if parts.next().is_some() {
        return None;
    }
    Some(out)
}

fn parse_canonical_ipv6_words(value: &str) -> Option<[u16; 8]> {
    if !value.contains(':') || value.bytes().any(|b| b.is_ascii_uppercase()) {
        return None;
    }
    let halves: Vec<&str> = value.split("::").collect();
    if halves.len() > 2 {
        return None;
    }
    let parse_half = |half: &str| -> Option<Vec<u16>> {
        if half.is_empty() {
            return Some(Vec::new());
        }
        let mut words = Vec::new();
        for group in half.split(':') {
            if group.is_empty()
                || group.len() > 4
                || !group
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                return None;
            }
            words.push(u16::from_str_radix(group, 16).ok()?);
        }
        Some(words)
    };
    let left = parse_half(halves[0])?;
    if halves.len() == 1 {
        return left.try_into().ok();
    }
    let right = parse_half(halves[1])?;
    if left.len() + right.len() >= 8 {
        return None;
    }
    let missing = 8 - left.len() - right.len();
    let mut out = Vec::with_capacity(8);
    out.extend_from_slice(&left);
    out.resize(left.len() + missing, 0);
    out.extend_from_slice(&right);
    out.try_into().ok()
}

/// Formats an IPv6 address using the WHATWG URL §3.5 / RFC 5952 canonical lowercase compressed form.
fn format_whatwg_canonical_ipv6(words: &[u16; 8]) -> String {
    let mut best_start = 0usize;
    let mut best_len = 0usize;
    let mut i = 0usize;
    while i < 8 {
        if words[i] == 0 {
            let start = i;
            while i < 8 && words[i] == 0 {
                i += 1;
            }
            let len = i - start;
            if len > best_len {
                best_start = start;
                best_len = len;
            }
        } else {
            i += 1;
        }
    }
    let compress = if best_len >= 2 {
        Some((best_start, best_start + best_len))
    } else {
        None
    };
    let mut out = String::new();
    let mut idx = 0usize;
    while idx < 8 {
        if let Some((cs, ce)) = compress
            && idx == cs
        {
            out.push_str("::");
            idx = ce;
            continue;
        }
        if !out.is_empty() && !out.ends_with("::") {
            out.push(':');
        }
        out.push_str(&format!("{:x}", words[idx]));
        idx += 1;
    }
    out
}

pub fn parse_tunnel_ip_key(value: &str) -> Option<String> {
    if has_js_edge_whitespace(value) || !has_no_control_chars(value) {
        return None;
    }
    if let Some([o0, o1, o2, o3]) = parse_ipv4_bytes(value) {
        if o0 == 0 || o0 == 127 || (o0 == 169 && o1 == 254) || o0 >= 224 {
            return None;
        }
        return Some(format!("v4:{o0}.{o1}.{o2}.{o3}"));
    }
    if let Some(words) = parse_canonical_ipv6_words(value) {
        let is_zero = words.iter().all(|&w| w == 0);
        let is_loopback = words[..7].iter().all(|&w| w == 0) && words[7] == 1;
        let is_ipv4_mapped = words[..5].iter().all(|&w| w == 0) && words[5] == 0xffff;
        let is_link_local = (words[0] & 0xffc0) == 0xfe80;
        let is_multicast = (words[0] & 0xff00) == 0xff00;
        if is_zero || is_loopback || is_ipv4_mapped || is_link_local || is_multicast {
            return None;
        }
        let hex: Vec<String> = words.iter().map(|w| format!("{w:04x}")).collect();
        return Some(format!("v6:{}", hex.join(":")));
    }
    None
}

/// Validates canonical non-loopback `https://host[:port]` origin without path, query, fragment, or userinfo.
pub fn is_valid_https_origin(value: &str) -> bool {
    if value.is_empty() || has_js_edge_whitespace(value) || !has_no_control_chars(value) {
        return false;
    }
    let Some(authority) = value.strip_prefix("https://") else {
        return false;
    };
    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
        || authority.contains('@')
        || authority.contains('\\')
        || authority.chars().any(is_js_whitespace)
    {
        return false;
    }
    let (host, port_opt) = if let Some(rest) = authority.strip_prefix('[') {
        let Some(end_bracket) = rest.find(']') else {
            return false;
        };
        let ipv6 = &rest[..end_bracket];
        let after = &rest[end_bracket + 1..];
        let port = if after.is_empty() {
            None
        } else if let Some(p) = after.strip_prefix(':') {
            Some(p)
        } else {
            return false;
        };
        (format!("[{ipv6}]"), port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        if h.contains(':') {
            return false;
        }
        (h.to_owned(), Some(p))
    } else {
        (authority.to_owned(), None)
    };

    if let Some(port_str) = port_opt {
        if port_str.is_empty()
            || (port_str.len() > 1 && port_str.starts_with('0'))
            || !port_str.bytes().all(|b| b.is_ascii_digit())
        {
            return false;
        }
        let Ok(port_num) = port_str.parse::<u16>() else {
            return false;
        };
        // Default port 443 is omitted in canonical URL.origin.
        if port_num == 0 || port_num == 443 {
            return false;
        }
    }

    if host.is_empty() || host.bytes().any(|b| b.is_ascii_uppercase()) {
        return false;
    }
    if host == "localhost" || host.ends_with(".localhost") {
        return false;
    }
    if let Some(bare) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let Some(words) = parse_canonical_ipv6_words(bare) else {
            return false;
        };
        if format_whatwg_canonical_ipv6(&words) != bare {
            return false;
        }
        return parse_tunnel_ip_key(bare).is_some();
    }
    if parse_ipv4_bytes(&host).is_some() {
        return parse_tunnel_ip_key(&host).is_some();
    }
    // Reject hosts ending in a numeric/hex/octal label that WHATWG URL would normalize as IPv4.
    if let Some(last_label) = host.rsplit('.').next() {
        let is_decimal = !last_label.is_empty() && last_label.bytes().all(|b| b.is_ascii_digit());
        let is_hex = last_label
            .strip_prefix("0x")
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_hexdigit()));
        if is_decimal || is_hex {
            return false;
        }
    }
    // Hostname labels: non-empty ASCII domain labels.
    !host.starts_with('.')
        && !host.ends_with('.')
        && !host.contains("..")
        && host.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

fn is_path_delim(c: char) -> bool {
    is_js_whitespace(c) || matches!(c, ':' | '(' | '"' | '\'' | '=' | ';' | ',' | '[')
}

fn is_js_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn contains_posix_or_multi_segment_path(value: &str) -> bool {
    let mut prev: Option<char> = None;
    for (idx, ch) in value.char_indices() {
        if ch == '/' {
            let after = &value[idx + 1..];
            if prev.is_none_or(is_path_delim)
                && after.as_bytes().first().is_some_and(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-')
                })
            {
                return true;
            }
            // Multi-segment `/[^\s/]+/[^\s/]+` anywhere.
            let mut chars = after.chars();
            if chars.next().is_some_and(|c| !is_js_whitespace(c) && c != '/') {
                for next in chars.by_ref() {
                    if is_js_whitespace(next) {
                        break;
                    }
                    if next == '/' {
                        if chars.next().is_some_and(|c| !is_js_whitespace(c) && c != '/') {
                            return true;
                        }
                        break;
                    }
                }
            }
        }
        prev = Some(ch);
    }
    false
}

fn contains_relative_or_home_or_windows_path(value: &str) -> bool {
    let mut prev: Option<char> = None;
    for (idx, ch) in value.char_indices() {
        if prev.is_none_or(is_path_delim) {
            let rest = &value[idx..];
            if rest.starts_with("~/") || rest.starts_with("./") || rest.starts_with("../") {
                return true;
            }
            let rest_bytes = rest.as_bytes();
            if rest_bytes.len() >= 3
                && rest_bytes[0].is_ascii_alphabetic()
                && rest_bytes[1] == b':'
                && (rest_bytes[2] == b'/' || rest_bytes[2] == b'\\')
            {
                return true;
            }
            if let Some(after) = rest.strip_prefix("\\\\")
                && after
                    .chars()
                    .next()
                    .is_some_and(|c| !is_js_whitespace(c) && c != '\\')
            {
                return true;
            }
        }
        prev = Some(ch);
    }
    false
}

fn contains_embedded_url_or_credential(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    for token in ["http://", "https://", "ws://", "wss://", "file://", "wsticket="] {
        for (idx, _) in lower.match_indices(token) {
            if idx == 0 || !is_js_word_byte(bytes[idx - 1]) {
                return true;
            }
        }
    }
    for (idx, _) in lower.match_indices("bearer") {
        let word_start = idx == 0 || !is_js_word_byte(bytes[idx - 1]);
        if !word_start {
            continue;
        }
        let after = &lower[idx + "bearer".len()..];
        let mut chars = after.chars();
        if chars.next().is_some_and(is_js_whitespace) && chars.any(|c| !is_js_whitespace(c)) {
            return true;
        }
    }
    false
}

fn parse_bracketed_ipv6_host(trimmed: &str) -> Option<&str> {
    let rest = trimmed.strip_prefix('[')?;
    let end = rest.find(']')?;
    let inside = &rest[..end];
    if inside.is_empty() {
        return None;
    }
    let mut tail = &rest[end + 1..];
    if let Some(after_colon) = tail.strip_prefix(':') {
        let digits_len = after_colon
            .bytes()
            .take_while(u8::is_ascii_digit)
            .count();
        if !(1..=5).contains(&digits_len) {
            return None;
        }
        tail = &after_colon[digits_len..];
    }
    if let Some(after_slash) = tail.strip_prefix('/') {
        let digits_len = after_slash
            .bytes()
            .take_while(u8::is_ascii_digit)
            .count();
        if !(1..=3).contains(&digits_len) {
            return None;
        }
        tail = &after_slash[digits_len..];
    }
    tail.is_empty().then_some(inside)
}

fn is_ipv4_mapped_ipv6_candidate(candidate: &str) -> bool {
    let Some(v4_part) = candidate.strip_prefix("::ffff:") else {
        return false;
    };
    let mut count = 0usize;
    for seg in v4_part.split('.') {
        count += 1;
        if !(1..=3).contains(&seg.len()) || !seg.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    count == 4
}

fn contains_ip_literal(value: &str) -> bool {
    // Scan IPv4 candidates delimited by non-[0-9.] characters.
    let bytes = value.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            let token = &value[start..i];
            let segs: Vec<&str> = token.split('.').collect();
            if segs.len() == 4
                && segs
                    .iter()
                    .all(|s| !s.is_empty() && s.len() <= 3 && s.parse::<u8>().is_ok())
            {
                return true;
            }
        } else {
            i += 1;
        }
    }

    // Scan IPv6 candidates.
    for raw_token in value.split(|c: char| {
        is_js_whitespace(c) || matches!(c, ',' | ';' | '(' | ')' | '"' | '\'' | '<' | '>' | '=')
    }) {
        if !raw_token.contains(':') {
            continue;
        }
        let trimmed = raw_token.trim_end_matches(['.', '!', '?']);
        let candidate = if let Some(host) = parse_bracketed_ipv6_host(trimmed) {
            host.to_ascii_lowercase()
        } else {
            let without_cidr = match trimmed.rsplit_once('/') {
                Some((left, prefix))
                    if (1..=3).contains(&prefix.len())
                        && prefix.bytes().all(|b| b.is_ascii_digit()) =>
                {
                    left
                }
                _ => trimmed,
            };
            without_cidr.to_ascii_lowercase()
        };
        if parse_canonical_ipv6_words(&candidate).is_some() {
            return true;
        }
        if is_ipv4_mapped_ipv6_candidate(&candidate) {
            return true;
        }
        if let Some((label, rest)) = candidate.split_once(':')
            && !label.is_empty()
            && label
                .bytes()
                .any(|b| !matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            && parse_canonical_ipv6_words(rest).is_some()
        {
            return true;
        }
    }
    false
}

pub fn is_sanitized_reason(value: &str) -> bool {
    !contains_posix_or_multi_segment_path(value)
        && !contains_relative_or_home_or_windows_path(value)
        && !contains_embedded_url_or_credential(value)
        && !contains_ip_literal(value)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct AndroidSharePeerId(String);

impl AndroidSharePeerId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_peer_id(&raw) {
            return Err("invalid AndroidSharePeerId");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for AndroidSharePeerId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct AndroidShareIpAddress(String);

impl AndroidShareIpAddress {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if parse_tunnel_ip_key(&raw).is_none() {
            return Err("expected a routable unicast IPv4 or lowercase canonical IPv6 address");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn tunnel_key(&self) -> String {
        parse_tunnel_ip_key(&self.0).expect("validated tunnel IP")
    }
}

impl<'de> Deserialize<'de> for AndroidShareIpAddress {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct AndroidShareHttpsOrigin(String);

impl AndroidShareHttpsOrigin {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_https_origin(&raw) {
            return Err("expected a canonical non-loopback HTTPS origin");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for AndroidShareHttpsOrigin {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct AndroidShareReservationId(String);

impl AndroidShareReservationId {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let raw = value.into();
        if !is_valid_entity_id(&raw) {
            return Err("invalid AndroidShareReservationId");
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for AndroidShareReservationId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct AndroidShareSanitizedReason(String);

impl AndroidShareSanitizedReason {
    pub fn new(value: impl Into<String>) -> Result<Self, &'static str> {
        let trimmed = TrimmedNonEmptyString::new(value)?.into_inner();
        if js_utf16_len(&trimmed) > ANDROID_SHARE_SANITIZED_REASON_MAX_LENGTH
            || !has_no_control_chars(&trimmed)
            || !is_sanitized_reason(&trimmed)
        {
            return Err(
                "reason must be sanitized without paths, IP literals, URLs, or credentials",
            );
        }
        Ok(Self(trimmed))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for AndroidShareSanitizedReason {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::new(raw).map_err(de::Error::custom)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct AndroidShareSessionDurationSeconds(u16);

impl AndroidShareSessionDurationSeconds {
    pub fn new(seconds: u16) -> Result<Self, &'static str> {
        if (ANDROID_SHARE_MIN_SESSION_DURATION_SECONDS..=ANDROID_SHARE_MAX_SESSION_DURATION_SECONDS)
            .contains(&seconds)
        {
            Ok(Self(seconds))
        } else {
            Err("sessionDurationSeconds must be between 60 and 3600")
        }
    }

    pub fn default_duration() -> Self {
        Self(ANDROID_SHARE_DEFAULT_SESSION_DURATION_SECONDS)
    }

    pub fn get(self) -> u16 {
        self.0
    }
}

impl<'de> Deserialize<'de> for AndroidShareSessionDurationSeconds {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u16::deserialize(deserializer)?;
        Self::new(value).map_err(de::Error::custom)
    }
}

/// Closed operator-owned policy for a shared Android phone (`deny_unknown_fields`, default 1800s).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidSharePolicy {
    pub peer_id: AndroidSharePeerId,
    pub phone_address: AndroidShareIpAddress,
    pub proxy_address: AndroidShareIpAddress,
    pub server_address: AndroidShareIpAddress,
    pub origin: AndroidShareHttpsOrigin,
    pub project_root: CanonicalAbsPath,
    pub project_label: TrimmedNonEmptyString,
    pub model: TrimmedNonEmptyString,
    pub session_duration_seconds: AndroidShareSessionDurationSeconds,
}

impl<'de> Deserialize<'de> for AndroidSharePolicy {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            peer_id: AndroidSharePeerId,
            phone_address: AndroidShareIpAddress,
            proxy_address: AndroidShareIpAddress,
            server_address: AndroidShareIpAddress,
            origin: AndroidShareHttpsOrigin,
            project_root: CanonicalAbsPath,
            project_label: TrimmedNonEmptyString,
            model: TrimmedNonEmptyString,
            #[serde(default = "AndroidShareSessionDurationSeconds::default_duration")]
            session_duration_seconds: AndroidShareSessionDurationSeconds,
        }
        let raw = Raw::deserialize(deserializer)?;
        if js_utf16_len(raw.project_label.as_str()) > 128
            || !has_no_control_chars(raw.project_label.as_str())
            || js_utf16_len(raw.model.as_str()) > 128
            || !has_no_control_chars(raw.model.as_str())
        {
            return Err(de::Error::custom("invalid projectLabel or model bounds"));
        }
        let phone_key = raw.phone_address.tunnel_key();
        if phone_key == raw.proxy_address.tunnel_key()
            || phone_key == raw.server_address.tunnel_key()
        {
            return Err(de::Error::custom(
                "phoneAddress must be distinct from proxyAddress and serverAddress",
            ));
        }
        Ok(Self {
            peer_id: raw.peer_id,
            phone_address: raw.phone_address,
            proxy_address: raw.proxy_address,
            server_address: raw.server_address,
            origin: raw.origin,
            project_root: raw.project_root,
            project_label: raw.project_label,
            model: raw.model,
            session_duration_seconds: raw.session_duration_seconds,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AndroidShareLifecycleState {
    NotSharing,
    Pairing,
    Ready,
    Reserved,
    InUse,
    Released,
    Interrupted,
    CleanupRequired,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AndroidShareEligibilityBlocker {
    AirplaneModeOff,
    NonWifiPhysicalNetwork,
    UnvalidatedNetwork,
    MeteredWifi,
    CaptivePortal,
    BlockedOrSuspendedNetwork,
    CellularOrAlternateUpstreamPresent,
    MultiplePhysicalInternetPaths,
    VpnMissing,
    VpnMissingPhoneAddress,
    VpnRoutesMissingProxyAddress,
    ConflictingVpnUnderlay,
    UnknownNetworkState,
    PhoneLocked,
    NotificationVisibilityDenied,
    WrongHttpsOrigin,
    SessionUngranted,
    SessionExpired,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidSharePolicySummary {
    pub origin: AndroidShareHttpsOrigin,
    pub project_label: TrimmedNonEmptyString,
    pub model: TrimmedNonEmptyString,
    pub enabled: bool,
    pub disabled_reason: Option<AndroidShareSanitizedReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_duration_seconds: Option<AndroidShareSessionDurationSeconds>,
}

impl<'de> Deserialize<'de> for AndroidSharePolicySummary {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            origin: AndroidShareHttpsOrigin,
            project_label: TrimmedNonEmptyString,
            model: TrimmedNonEmptyString,
            enabled: bool,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            disabled_reason: Option<AndroidShareSanitizedReason>,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            session_duration_seconds: Option<AndroidShareSessionDurationSeconds>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if js_utf16_len(raw.project_label.as_str()) > 128
            || !has_no_control_chars(raw.project_label.as_str())
            || js_utf16_len(raw.model.as_str()) > 128
        {
            return Err(de::Error::custom("invalid policy summary label or model"));
        }
        if raw.enabled && raw.disabled_reason.is_some() {
            return Err(de::Error::custom(
                "An enabled share policy summary must have disabledReason set to null.",
            ));
        }
        if !raw.enabled && raw.disabled_reason.is_none() {
            return Err(de::Error::custom(
                "A disabled share policy summary must include a sanitized disabledReason.",
            ));
        }
        Ok(Self {
            origin: raw.origin,
            project_label: raw.project_label,
            model: raw.model,
            enabled: raw.enabled,
            disabled_reason: raw.disabled_reason,
            session_duration_seconds: raw.session_duration_seconds,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidShareOwnerSummary {
    pub thread_id: ThreadId,
    pub thread_label: Option<TrimmedNonEmptyString>,
}

impl<'de> Deserialize<'de> for AndroidShareOwnerSummary {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            thread_id: ThreadId,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            thread_label: Option<TrimmedNonEmptyString>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if let Some(label) = &raw.thread_label
            && (js_utf16_len(label.as_str()) > 256 || !has_no_control_chars(label.as_str()))
        {
            return Err(de::Error::custom("invalid threadLabel"));
        }
        Ok(Self {
            thread_id: raw.thread_id,
            thread_label: raw.thread_label,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidShareReservationMetadata {
    pub reservation_id: AndroidShareReservationId,
    pub thread_id: ThreadId,
    pub claimed_at: IsoDateTime,
    pub expires_at: IsoDateTime,
    pub revoked_at: Option<IsoDateTime>,
}

impl<'de> Deserialize<'de> for AndroidShareReservationMetadata {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            reservation_id: AndroidShareReservationId,
            thread_id: ThreadId,
            claimed_at: IsoDateTime,
            expires_at: IsoDateTime,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            revoked_at: Option<IsoDateTime>,
        }
        let raw = Raw::deserialize(deserializer)?;
        let claimed_ms = raw.claimed_at.utc_ms();
        if raw.expires_at.utc_ms() <= claimed_ms {
            return Err(de::Error::custom(
                "Reservation expiresAt must be strictly after claimedAt.",
            ));
        }
        if let Some(revoked) = &raw.revoked_at
            && revoked.utc_ms() < claimed_ms
        {
            return Err(de::Error::custom(
                "Reservation revokedAt cannot precede claimedAt.",
            ));
        }
        Ok(Self {
            reservation_id: raw.reservation_id,
            thread_id: raw.thread_id,
            claimed_at: raw.claimed_at,
            expires_at: raw.expires_at,
            revoked_at: raw.revoked_at,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidShareAdvertisedQueueEntry {
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "crate::primitives::OptionalNullable::is_absent")]
    pub thread_label: crate::primitives::OptionalNullable<TrimmedNonEmptyString>,
    pub position: PositiveInt,
    pub requested_at: IsoDateTime,
    pub claim_expires_at: Option<IsoDateTime>,
}

impl<'de> Deserialize<'de> for AndroidShareAdvertisedQueueEntry {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            thread_id: ThreadId,
            #[serde(default)]
            thread_label: crate::primitives::OptionalNullable<TrimmedNonEmptyString>,
            position: PositiveInt,
            requested_at: IsoDateTime,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            claim_expires_at: Option<IsoDateTime>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if let crate::primitives::OptionalNullable::Value(label) = &raw.thread_label
            && (js_utf16_len(label.as_str()) > 256 || !has_no_control_chars(label.as_str()))
        {
            return Err(de::Error::custom("invalid queue entry threadLabel"));
        }
        if let Some(claim_exp) = &raw.claim_expires_at
            && claim_exp.utc_ms() <= raw.requested_at.utc_ms()
        {
            return Err(de::Error::custom(
                "Queue entry claimExpiresAt must be strictly after requestedAt.",
            ));
        }
        Ok(Self {
            thread_id: raw.thread_id,
            thread_label: raw.thread_label,
            position: raw.position,
            requested_at: raw.requested_at,
            claim_expires_at: raw.claim_expires_at,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidShareAdvertisedState {
    pub device_id: DeviceId,
    pub policy: AndroidSharePolicySummary,
    pub lifecycle_state: AndroidShareLifecycleState,
    pub eligibility_blockers: Vec<AndroidShareEligibilityBlocker>,
    pub active_session_expires_at: Option<IsoDateTime>,
    pub owner: Option<AndroidShareOwnerSummary>,
    pub reservation: Option<AndroidShareReservationMetadata>,
    pub queue: Vec<AndroidShareAdvertisedQueueEntry>,
    pub updated_at: IsoDateTime,
}

impl<'de> Deserialize<'de> for AndroidShareAdvertisedState {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            device_id: DeviceId,
            policy: AndroidSharePolicySummary,
            lifecycle_state: AndroidShareLifecycleState,
            eligibility_blockers: Vec<AndroidShareEligibilityBlocker>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            active_session_expires_at: Option<IsoDateTime>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            owner: Option<AndroidShareOwnerSummary>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            reservation: Option<AndroidShareReservationMetadata>,
            queue: Vec<AndroidShareAdvertisedQueueEntry>,
            updated_at: IsoDateTime,
        }
        let raw = Raw::deserialize(deserializer)?;

        let mut blocker_set = BTreeSet::new();
        for b in &raw.eligibility_blockers {
            if !blocker_set.insert(*b) {
                return Err(de::Error::custom(
                    "eligibilityBlockers must not contain duplicate entries.",
                ));
            }
        }

        let mut seen_threads = BTreeSet::new();
        for (idx, entry) in raw.queue.iter().enumerate() {
            if entry.position.get() != (idx as u64) + 1 {
                return Err(de::Error::custom(
                    "Queue positions must be contiguous 1-based FIFO ordinals.",
                ));
            }
            if !seen_threads.insert(entry.thread_id.as_str()) {
                return Err(de::Error::custom(
                    "A thread may have at most one outstanding wait entry per device.",
                ));
            }
            if entry.claim_expires_at.is_some()
                && (raw.lifecycle_state != AndroidShareLifecycleState::Reserved || idx != 0)
            {
                return Err(de::Error::custom(
                    "Only queue position 1 in lifecycleState 'reserved' may carry a claimExpiresAt deadline.",
                ));
            }
        }

        let updated_ms = raw.updated_at.utc_ms();
        let active_expiry_ms = raw.active_session_expires_at.as_ref().map(IsoDateTime::utc_ms);

        match raw.lifecycle_state {
            AndroidShareLifecycleState::NotSharing | AndroidShareLifecycleState::Pairing => {
                if raw.active_session_expires_at.is_some()
                    || raw.owner.is_some()
                    || raw.reservation.is_some()
                {
                    return Err(de::Error::custom(
                        "not_sharing/pairing must have null activeSessionExpiresAt, owner, and reservation.",
                    ));
                }
            }
            AndroidShareLifecycleState::Ready
            | AndroidShareLifecycleState::Reserved
            | AndroidShareLifecycleState::InUse => {
                let Some(exp_ms) = active_expiry_ms else {
                    return Err(de::Error::custom(
                        "Live state requires activeSessionExpiresAt.",
                    ));
                };
                if !raw.policy.enabled || !raw.eligibility_blockers.is_empty() || exp_ms <= updated_ms
                {
                    return Err(de::Error::custom(
                        "Live state requires enabled policy, zero blockers, and unexpired activeSessionExpiresAt.",
                    ));
                }
            }
            _ => {}
        }

        if raw.lifecycle_state == AndroidShareLifecycleState::Ready
            && (raw.owner.is_some() || raw.reservation.is_some())
        {
            return Err(de::Error::custom(
                "State 'ready' must not have an owner or active reservation.",
            ));
        }

        if raw.lifecycle_state == AndroidShareLifecycleState::Reserved {
            let Some(owner) = &raw.owner else {
                return Err(de::Error::custom(
                    "State 'reserved' must name the reserved owner thread.",
                ));
            };
            let head = raw.queue.first();
            let has_queue_claim = head.is_some_and(|h| {
                h.thread_id == owner.thread_id && h.claim_expires_at.is_some()
            });
            let has_live_res = raw.reservation.as_ref().is_some_and(|r| {
                r.thread_id == owner.thread_id && r.revoked_at.is_none()
            });
            if !has_queue_claim && !has_live_res {
                return Err(de::Error::custom(
                    "State 'reserved' must carry an active claim deadline on queue[0] or an unrevoked reservation matching owner.",
                ));
            }
            if let Some(res) = &raw.reservation {
                if res.thread_id != owner.thread_id || res.revoked_at.is_some() {
                    return Err(de::Error::custom(
                        "State 'reserved' reservation must match owner and remain unrevoked.",
                    ));
                }
                let res_exp_ms = res.expires_at.utc_ms();
                if res_exp_ms <= updated_ms {
                    return Err(de::Error::custom(
                        "State 'reserved' cannot advertise an expired reservation.",
                    ));
                }
                if active_expiry_ms.is_some_and(|a| res_exp_ms > a) {
                    return Err(de::Error::custom(
                        "Reservation expiresAt cannot exceed activeSessionExpiresAt.",
                    ));
                }
                if res_exp_ms - updated_ms > ANDROID_SHARE_CLAIM_TIMEOUT_MS
                    || res_exp_ms - res.claimed_at.utc_ms() > ANDROID_SHARE_CLAIM_TIMEOUT_MS
                {
                    return Err(de::Error::custom(
                        "State 'reserved' reservation cannot exceed the 90s claim window.",
                    ));
                }
            }
            if raw
                .queue
                .iter()
                .skip(1)
                .any(|entry| entry.thread_id == owner.thread_id)
            {
                return Err(de::Error::custom(
                    "Reserved owner thread cannot appear behind another entry in the queue.",
                ));
            }
            if let Some(head) = head
                && let Some(claim_exp) = &head.claim_expires_at
            {
                if head.thread_id != owner.thread_id {
                    return Err(de::Error::custom(
                        "Claiming queue head must match owner in state 'reserved'.",
                    ));
                }
                let claim_exp_ms = claim_exp.utc_ms();
                if claim_exp_ms <= updated_ms
                    || active_expiry_ms.is_some_and(|a| claim_exp_ms > a)
                    || claim_exp_ms - updated_ms > ANDROID_SHARE_CLAIM_TIMEOUT_MS
                {
                    return Err(de::Error::custom(
                        "Invalid queue claimExpiresAt window in state 'reserved'.",
                    ));
                }
                if let Some(res) = &raw.reservation
                    && res.expires_at.utc_ms() != claim_exp_ms
                {
                    return Err(de::Error::custom(
                        "State 'reserved' reservation expiresAt must match queue[0].claimExpiresAt.",
                    ));
                }
            }
        }

        if raw.lifecycle_state == AndroidShareLifecycleState::InUse {
            let (Some(owner), Some(res)) = (&raw.owner, &raw.reservation) else {
                return Err(de::Error::custom(
                    "State 'in_use' requires both owner and reservation.",
                ));
            };
            if res.thread_id != owner.thread_id || res.revoked_at.is_some() {
                return Err(de::Error::custom(
                    "State 'in_use' reservation must match owner and remain unrevoked.",
                ));
            }
            if seen_threads.contains(owner.thread_id.as_str()) {
                return Err(de::Error::custom(
                    "Active owner thread cannot simultaneously wait in the same device queue.",
                ));
            }
            let res_exp_ms = res.expires_at.utc_ms();
            if res_exp_ms <= updated_ms || active_expiry_ms.is_some_and(|a| res_exp_ms > a) {
                return Err(de::Error::custom(
                    "State 'in_use' reservation is expired or exceeds activeSessionExpiresAt.",
                ));
            }
        }

        if matches!(
            raw.lifecycle_state,
            AndroidShareLifecycleState::Released
                | AndroidShareLifecycleState::Interrupted
                | AndroidShareLifecycleState::CleanupRequired
        ) {
            if raw.lifecycle_state == AndroidShareLifecycleState::Released && raw.owner.is_some() {
                return Err(de::Error::custom(
                    "State 'released' must not retain an active owner.",
                ));
            }
            if raw
                .reservation
                .as_ref()
                .is_some_and(|r| r.revoked_at.is_none())
            {
                return Err(de::Error::custom(
                    "Released/interrupted/cleanup_required cannot retain an unrevoked reservation.",
                ));
            }
        }

        if let (Some(owner), Some(res)) = (&raw.owner, &raw.reservation)
            && res.thread_id != owner.thread_id
        {
            return Err(de::Error::custom(
                "Reservation threadId must match owner threadId.",
            ));
        }

        Ok(Self {
            device_id: raw.device_id,
            policy: raw.policy,
            lifecycle_state: raw.lifecycle_state,
            eligibility_blockers: raw.eligibility_blockers,
            active_session_expires_at: raw.active_session_expires_at,
            owner: raw.owner,
            reservation: raw.reservation,
            queue: raw.queue,
            updated_at: raw.updated_at,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceToolWaitInput {
    pub device_id: DeviceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<TrimmedNonEmptyString>,
}

impl<'de> Deserialize<'de> for DeviceToolWaitInput {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Raw {
            device_id: DeviceId,
            #[serde(default, deserialize_with = "serde_helpers::optional_non_null")]
            reason: Option<TrimmedNonEmptyString>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if let Some(reason) = &raw.reason
            && (js_utf16_len(reason.as_str()) > ANDROID_SHARE_WAIT_REASON_MAX_LENGTH
                || !has_no_control_chars(reason.as_str()))
        {
            return Err(de::Error::custom("invalid DeviceToolWaitInput reason"));
        }
        Ok(Self {
            device_id: raw.device_id,
            reason: raw.reason,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceToolWaitStatus {
    Queued,
    AlreadyQueued,
    ReadyToClaim,
    AlreadyOwner,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceToolWaitResult {
    pub device_id: DeviceId,
    pub status: DeviceToolWaitStatus,
    pub position: Option<PositiveInt>,
    pub queue_length: u64,
    pub lifecycle_state: AndroidShareLifecycleState,
    pub claim_expires_at: Option<IsoDateTime>,
    pub active_session_expires_at: Option<IsoDateTime>,
}

impl<'de> Deserialize<'de> for DeviceToolWaitResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            device_id: DeviceId,
            status: DeviceToolWaitStatus,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            position: Option<PositiveInt>,
            queue_length: u64,
            lifecycle_state: AndroidShareLifecycleState,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            claim_expires_at: Option<IsoDateTime>,
            #[serde(deserialize_with = "serde_helpers::required_nullable")]
            active_session_expires_at: Option<IsoDateTime>,
        }
        let raw = Raw::deserialize(deserializer)?;
        if matches!(
            raw.lifecycle_state,
            AndroidShareLifecycleState::NotSharing | AndroidShareLifecycleState::Pairing
        ) && raw.active_session_expires_at.is_some()
        {
            return Err(de::Error::custom(
                "not_sharing/pairing wait result must have null activeSessionExpiresAt.",
            ));
        }
        if matches!(
            raw.lifecycle_state,
            AndroidShareLifecycleState::Ready
                | AndroidShareLifecycleState::Reserved
                | AndroidShareLifecycleState::InUse
        ) && raw.active_session_expires_at.is_none()
        {
            return Err(de::Error::custom(
                "Live state wait result requires activeSessionExpiresAt.",
            ));
        }
        match raw.status {
            DeviceToolWaitStatus::AlreadyOwner => {
                if raw.lifecycle_state != AndroidShareLifecycleState::InUse
                    || raw.position.is_some()
                    || raw.claim_expires_at.is_some()
                {
                    return Err(de::Error::custom(
                        "already_owner wait result requires lifecycleState 'in_use' and null position/claimExpiresAt.",
                    ));
                }
            }
            DeviceToolWaitStatus::ReadyToClaim => {
                let (Some(pos), Some(claim_exp), Some(active_exp)) = (
                    raw.position,
                    &raw.claim_expires_at,
                    &raw.active_session_expires_at,
                ) else {
                    return Err(de::Error::custom(
                        "ready_to_claim requires position=1, claimExpiresAt, and activeSessionExpiresAt.",
                    ));
                };
                if raw.lifecycle_state != AndroidShareLifecycleState::Reserved
                    || pos.get() != 1
                    || pos.get() > raw.queue_length
                    || claim_exp.utc_ms() > active_exp.utc_ms()
                {
                    return Err(de::Error::custom(
                        "Invalid ready_to_claim wait result invariants.",
                    ));
                }
            }
            DeviceToolWaitStatus::Queued | DeviceToolWaitStatus::AlreadyQueued => {
                let Some(pos) = raw.position else {
                    return Err(de::Error::custom(
                        "queued/already_queued requires a 1-based position.",
                    ));
                };
                if pos.get() > raw.queue_length || raw.claim_expires_at.is_some() {
                    return Err(de::Error::custom(
                        "queued/already_queued requires position <= queueLength and null claimExpiresAt.",
                    ));
                }
            }
        }
        Ok(Self {
            device_id: raw.device_id,
            status: raw.status,
            position: raw.position,
            queue_length: raw.queue_length,
            lifecycle_state: raw.lifecycle_state,
            claim_expires_at: raw.claim_expires_at,
            active_session_expires_at: raw.active_session_expires_at,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeviceToolCancelWaitInput {
    pub device_id: DeviceId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceToolCancelWaitStatus {
    Cancelled,
    NotQueued,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceToolCancelWaitResult {
    pub device_id: DeviceId,
    pub status: DeviceToolCancelWaitStatus,
    pub cancelled: bool,
    pub queue_length: u64,
    pub lifecycle_state: AndroidShareLifecycleState,
}

impl<'de> Deserialize<'de> for DeviceToolCancelWaitResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Raw {
            device_id: DeviceId,
            status: DeviceToolCancelWaitStatus,
            cancelled: bool,
            queue_length: u64,
            lifecycle_state: AndroidShareLifecycleState,
        }
        let raw = Raw::deserialize(deserializer)?;
        if raw.cancelled != (raw.status == DeviceToolCancelWaitStatus::Cancelled) {
            return Err(de::Error::custom(
                "cancelled must be true if and only if status is 'cancelled'.",
            ));
        }
        Ok(Self {
            device_id: raw.device_id,
            status: raw.status,
            cancelled: raw.cancelled,
            queue_length: raw.queue_length,
            lifecycle_state: raw.lifecycle_state,
        })
    }
}
