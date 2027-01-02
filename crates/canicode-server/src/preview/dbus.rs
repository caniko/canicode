//! Minimal Linux systemd user-session D-Bus wire client with `SCM_RIGHTS` FD passing.
//!
//! Talks directly to `org.freedesktop.systemd1` over `DBUS_SESSION_BUS_ADDRESS` (or
//! `$XDG_RUNTIME_DIR/bus`) with zero external binaries (`systemd-run` is never invoked).

#![cfg(target_os = "linux")]

use std::io::{ErrorKind, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

use nix::unistd::Uid;
use thiserror::Error;

const DBUS_DEST_BUS: &str = "org.freedesktop.DBus";
const DBUS_PATH_BUS: &str = "/org/freedesktop/DBus";
const DBUS_IFACE_BUS: &str = "org.freedesktop.DBus";

const SYSTEMD_DEST: &str = "org.freedesktop.systemd1";
const SYSTEMD_PATH: &str = "/org/freedesktop/systemd1";
const SYSTEMD_IFACE: &str = "org.freedesktop.systemd1.Manager";

const MSG_TYPE_METHOD_CALL: u8 = 1;
const MSG_TYPE_METHOD_RETURN: u8 = 2;
const MSG_TYPE_ERROR: u8 = 3;

const HEADER_FIELD_PATH: u8 = 1;
const HEADER_FIELD_INTERFACE: u8 = 2;
const HEADER_FIELD_MEMBER: u8 = 3;
const HEADER_FIELD_ERROR_NAME: u8 = 4;
const HEADER_FIELD_REPLY_SERIAL: u8 = 5;
const HEADER_FIELD_DESTINATION: u8 = 6;
const HEADER_FIELD_SIGNATURE: u8 = 8;
const HEADER_FIELD_UNIX_FDS: u8 = 9;

#[derive(Debug, Error)]
pub enum DbusError {
    #[error("systemd user D-Bus session address unavailable: {0}")]
    Unavailable(String),
    #[error("D-Bus I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("D-Bus authentication failed: {0}")]
    AuthFailed(String),
    #[error("D-Bus peer refused UNIX_FD negotiation: {0}")]
    UnixFdUnsupported(String),
    #[error("D-Bus protocol error: {0}")]
    Protocol(String),
    #[error("D-Bus remote error {name}: {message}")]
    RemoteError { name: String, message: String },
}

/// Process entry returned by `org.freedesktop.systemd1.Manager.GetUnitProcesses`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnitProcessInfo {
    pub cgroup_path: String,
    pub pid: u32,
    pub command_line: String,
}

/// Specification for `org.freedesktop.systemd1.Manager.StartTransientUnit`.
#[derive(Clone, Debug)]
pub struct TransientServiceSpec {
    pub unit_name: String,
    pub description: String,
    pub exec_path: String,
    pub exec_argv: Vec<String>,
    pub working_directory: Option<String>,
    pub environment: Vec<String>,
    pub timeout_stop_usec: u64,
    pub stdin_fd: RawFd,
}

/// Resolved Linux D-Bus socket endpoint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BusEndpoint {
    UnixPath(PathBuf),
    Abstract(Vec<u8>),
}

/// Resolves the session D-Bus endpoint from `DBUS_SESSION_BUS_ADDRESS` or `$XDG_RUNTIME_DIR/bus`.
pub fn resolve_session_bus_endpoint(
    dbus_addr: Option<&str>,
    xdg_runtime_dir: Option<&str>,
) -> Result<BusEndpoint, DbusError> {
    if let Some(raw) = dbus_addr.map(str::trim).filter(|s| !s.is_empty()) {
        for entry in raw.split(';') {
            let entry = entry.trim();
            let Some(rest) = entry.strip_prefix("unix:") else {
                continue;
            };
            for kv in rest.split(',') {
                if let Some(path) = kv.strip_prefix("path=") {
                    let decoded = percent_decode(path)?;
                    return Ok(BusEndpoint::UnixPath(PathBuf::from(decoded)));
                }
                if let Some(abs) = kv.strip_prefix("abstract=") {
                    let decoded = percent_decode(abs)?;
                    return Ok(BusEndpoint::Abstract(decoded.into_bytes()));
                }
            }
        }
        return Err(DbusError::Unavailable(format!(
            "no unix transport in DBUS_SESSION_BUS_ADDRESS ({raw})"
        )));
    }

    if let Some(runtime_dir) = xdg_runtime_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(runtime_dir).join("bus");
        if candidate.exists() {
            return Ok(BusEndpoint::UnixPath(candidate));
        }
    }

    Err(DbusError::Unavailable(
        "neither DBUS_SESSION_BUS_ADDRESS nor $XDG_RUNTIME_DIR/bus is available".to_string(),
    ))
}

fn percent_decode(input: &str) -> Result<String, DbusError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(DbusError::Protocol("truncated percent escape in bus address".into()));
            }
            let hex_str = std::str::from_utf8(&bytes[i + 1..i + 3])
                .map_err(|_| DbusError::Protocol("invalid UTF-8 in bus address escape".into()))?;
            let val = u8::from_str_radix(hex_str, 16)
                .map_err(|_| DbusError::Protocol("invalid hex in bus address escape".into()))?;
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| DbusError::Protocol("non-UTF-8 bus path".into()))
}

fn connect_endpoint(endpoint: &BusEndpoint) -> Result<UnixStream, DbusError> {
    match endpoint {
        BusEndpoint::UnixPath(path) => {
            let stream = UnixStream::connect(path)?;
            stream.set_read_timeout(Some(Duration::from_secs(5)))?;
            stream.set_write_timeout(Some(Duration::from_secs(5)))?;
            Ok(stream)
        }
        BusEndpoint::Abstract(name) => {
            use std::os::linux::net::SocketAddrExt;
            use std::os::unix::net::SocketAddr;
            let addr = SocketAddr::from_abstract_name(name)
                .map_err(|e| DbusError::Unavailable(format!("invalid abstract bus name: {e}")))?;
            let stream = UnixStream::connect_addr(&addr)?;
            stream.set_read_timeout(Some(Duration::from_secs(5)))?;
            stream.set_write_timeout(Some(Duration::from_secs(5)))?;
            Ok(stream)
        }
    }
}

/// Connected D-Bus session client capable of passing UNIX FDs to `org.freedesktop.systemd1`.
pub struct SystemdDbusClient {
    stream: UnixStream,
    next_serial: u32,
}

impl SystemdDbusClient {
    pub fn connect_session() -> Result<Self, DbusError> {
        let dbus_addr = std::env::var("DBUS_SESSION_BUS_ADDRESS").ok();
        let xdg_runtime = std::env::var("XDG_RUNTIME_DIR").ok();
        let endpoint = resolve_session_bus_endpoint(dbus_addr.as_deref(), xdg_runtime.as_deref())?;
        Self::connect(&endpoint)
    }

    pub fn connect(endpoint: &BusEndpoint) -> Result<Self, DbusError> {
        let mut stream = connect_endpoint(endpoint)?;
        sasl_authenticate(&mut stream)?;
        let mut client = Self {
            stream,
            next_serial: 1,
        };
        client.hello()?;
        Ok(client)
    }

    fn alloc_serial(&mut self) -> u32 {
        let s = self.next_serial;
        self.next_serial = self.next_serial.wrapping_add(1).max(1);
        s
    }

    fn hello(&mut self) -> Result<String, DbusError> {
        let reply = self.call(
            DBUS_DEST_BUS,
            DBUS_PATH_BUS,
            DBUS_IFACE_BUS,
            "Hello",
            "",
            &[],
            &[],
        )?;
        let mut dec = Decoder::new(&reply.body);
        dec.read_string()
    }

    /// Invokes `org.freedesktop.systemd1.Manager.StartTransientUnit` with strict containment
    /// properties and `StandardInputFileDescriptor` passed over `SCM_RIGHTS`.
    pub fn start_transient_service(&mut self, spec: &TransientServiceSpec) -> Result<String, DbusError> {
        let mut body = Encoder::new();
        // s name
        body.write_string(&spec.unit_name);
        // s mode = "fail"
        body.write_string("fail");
        // a(sv) properties
        body.write_array(8, |arr| {
            write_prop_string(arr, "Description", &spec.description);
            write_prop_string(arr, "Type", "exec");
            write_prop_string(arr, "KillMode", "control-group");
            write_prop_u64(arr, "TimeoutStopUSec", spec.timeout_stop_usec);
            write_prop_bool(arr, "SendSIGKILL", true);
            write_prop_string(arr, "Restart", "no");
            write_prop_string(arr, "CollectMode", "inactive-or-failed");
            write_prop_unix_fd(arr, "StandardInputFileDescriptor", 0);
            if let Some(ref wd) = spec.working_directory {
                write_prop_string(arr, "WorkingDirectory", wd);
            }
            if !spec.environment.is_empty() {
                write_prop_string_array(arr, "Environment", &spec.environment);
            }
            write_prop_exec_start(arr, &spec.exec_path, &spec.exec_argv, false);
        });
        // a(sa(sv)) aux (empty)
        body.write_array(8, |_| {});

        let reply = self.call(
            SYSTEMD_DEST,
            SYSTEMD_PATH,
            SYSTEMD_IFACE,
            "StartTransientUnit",
            "ssa(sv)a(sa(sv))",
            &body.buf,
            &[spec.stdin_fd],
        )?;
        let mut dec = Decoder::new(&reply.body);
        dec.read_string()
    }

    /// Stops a unit (`mode = "replace"`). Ignores `NoSuchUnit` cleanly when already collected.
    pub fn stop_unit(&mut self, unit_name: &str) -> Result<Option<String>, DbusError> {
        let mut body = Encoder::new();
        body.write_string(unit_name);
        body.write_string("replace");
        match self.call(
            SYSTEMD_DEST,
            SYSTEMD_PATH,
            SYSTEMD_IFACE,
            "StopUnit",
            "ss",
            &body.buf,
            &[],
        ) {
            Ok(reply) => {
                let mut dec = Decoder::new(&reply.body);
                Ok(Some(dec.read_string()?))
            }
            Err(DbusError::RemoteError { ref name, .. })
                if name == "org.freedesktop.systemd1.NoSuchUnit" =>
            {
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }

    /// Queries processes currently inside a systemd unit's cgroup (`GetUnitProcesses`).
    /// Returns an empty `Vec` if the unit no longer exists (already collected/inactive).
    pub fn get_unit_processes(&mut self, unit_name: &str) -> Result<Vec<UnitProcessInfo>, DbusError> {
        let mut body = Encoder::new();
        body.write_string(unit_name);
        let reply = match self.call(
            SYSTEMD_DEST,
            SYSTEMD_PATH,
            SYSTEMD_IFACE,
            "GetUnitProcesses",
            "s",
            &body.buf,
            &[],
        ) {
            Ok(r) => r,
            Err(DbusError::RemoteError { ref name, .. })
                if name == "org.freedesktop.systemd1.NoSuchUnit" =>
            {
                return Ok(Vec::new());
            }
            Err(e) => return Err(e),
        };
        let mut dec = Decoder::new(&reply.body);
        let array_len = dec.read_u32()? as usize;
        dec.align(8)?;
        let end = dec
            .pos
            .checked_add(array_len)
            .ok_or_else(|| DbusError::Protocol("array length overflow".into()))?;
        if end > dec.buf.len() {
            return Err(DbusError::Protocol("truncated GetUnitProcesses array".into()));
        }
        let mut out = Vec::new();
        while dec.pos < end {
            dec.align(8)?;
            let cgroup_path = dec.read_string()?;
            let pid = dec.read_u32()?;
            let command_line = dec.read_string()?;
            out.push(UnitProcessInfo {
                cgroup_path,
                pid,
                command_line,
            });
        }
        Ok(out)
    }

    /// Resets a unit's failed state if present (best-effort cleanup).
    pub fn reset_failed_unit(&mut self, unit_name: &str) -> Result<(), DbusError> {
        let mut body = Encoder::new();
        body.write_string(unit_name);
        match self.call(
            SYSTEMD_DEST,
            SYSTEMD_PATH,
            SYSTEMD_IFACE,
            "ResetFailedUnit",
            "s",
            &body.buf,
            &[],
        ) {
            Ok(_) => Ok(()),
            Err(DbusError::RemoteError { ref name, .. })
                if name == "org.freedesktop.systemd1.NoSuchUnit" =>
            {
                Ok(())
            }
            Err(e) => Err(e),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn call(
        &mut self,
        dest: &str,
        path: &str,
        iface: &str,
        member: &str,
        signature: &str,
        body: &[u8],
        fds: &[RawFd],
    ) -> Result<DbusReply, DbusError> {
        let serial = self.alloc_serial();
        let msg = build_method_call(serial, dest, path, iface, member, signature, body, fds.len() as u32);
        send_message_with_fds(&self.stream, &msg, fds)?;

        loop {
            let parsed = read_message(&mut self.stream)?;
            if parsed.reply_serial != Some(serial) {
                continue;
            }
            match parsed.msg_type {
                MSG_TYPE_METHOD_RETURN => {
                    return Ok(DbusReply { body: parsed.body });
                }
                MSG_TYPE_ERROR => {
                    let name = parsed
                        .error_name
                        .unwrap_or_else(|| "org.freedesktop.DBus.Error.Failed".to_string());
                    let message = if parsed.signature.as_deref().unwrap_or("").starts_with('s') {
                        Decoder::new(&parsed.body).read_string().unwrap_or_default()
                    } else {
                        String::new()
                    };
                    return Err(DbusError::RemoteError { name, message });
                }
                _ => continue,
            }
        }
    }
}

fn sasl_authenticate(stream: &mut UnixStream) -> Result<(), DbusError> {
    let uid_ascii = Uid::effective().as_raw().to_string();
    let uid_hex = hex::encode(uid_ascii.as_bytes());
    let mut auth_cmd = Vec::with_capacity(32);
    auth_cmd.push(0u8);
    auth_cmd.extend_from_slice(format!("AUTH EXTERNAL {uid_hex}\r\n").as_bytes());
    stream.write_all(&auth_cmd)?;
    stream.flush()?;

    let line = read_crlf_line(stream)?;
    if !line.starts_with("OK ") {
        return Err(DbusError::AuthFailed(line));
    }

    stream.write_all(b"NEGOTIATE_UNIX_FD\r\n")?;
    stream.flush()?;
    let fd_line = read_crlf_line(stream)?;
    if fd_line != "AGREE_UNIX_FD" {
        return Err(DbusError::UnixFdUnsupported(fd_line));
    }

    stream.write_all(b"BEGIN\r\n")?;
    stream.flush()?;
    Ok(())
}

fn read_crlf_line(stream: &mut UnixStream) -> Result<String, DbusError> {
    let mut buf = Vec::with_capacity(64);
    let mut byte = [0u8; 1];
    loop {
        stream.read_exact(&mut byte)?;
        buf.push(byte[0]);
        if buf.len() >= 2 && buf[buf.len() - 2] == b'\r' && buf[buf.len() - 1] == b'\n' {
            buf.truncate(buf.len() - 2);
            return String::from_utf8(buf)
                .map_err(|_| DbusError::Protocol("non-UTF-8 SASL response".into()));
        }
        if buf.len() > 4096 {
            return Err(DbusError::Protocol("SASL line exceeded 4096 bytes".into()));
        }
    }
}

fn send_message_with_fds(stream: &UnixStream, data: &[u8], fds: &[RawFd]) -> Result<(), DbusError> {
    let sock_fd = stream.as_raw_fd();
    let mut offset = 0;
    let mut sent_fds = false;
    while offset < data.len() {
        let mut iov = nix::libc::iovec {
            iov_base: data[offset..].as_ptr() as *mut nix::libc::c_void,
            iov_len: data.len() - offset,
        };
        let attach_fds = !fds.is_empty() && !sent_fds;
        let fd_bytes = std::mem::size_of_val(fds);
        // SAFETY: CMSG_SPACE computes aligned control buffer size for `fd_bytes`.
        let cmsg_space = if attach_fds {
            unsafe { nix::libc::CMSG_SPACE(fd_bytes as u32) as usize }
        } else {
            0
        };
        let cmsg_words = cmsg_space.div_ceil(std::mem::size_of::<usize>());
        let mut cmsg_buf = vec![0usize; cmsg_words];

        // SAFETY: `msghdr` is zero-initialized and all pointers remain valid across `sendmsg`.
        let mut hdr: nix::libc::msghdr = unsafe { std::mem::zeroed() };
        hdr.msg_iov = &mut iov;
        hdr.msg_iovlen = 1;
        if attach_fds {
            hdr.msg_control = cmsg_buf.as_mut_ptr() as *mut nix::libc::c_void;
            hdr.msg_controllen = cmsg_space as _;
            // SAFETY: `cmsg_buf` was sized with `CMSG_SPACE(fd_bytes)` so CMSG_FIRSTHDR is non-null.
            unsafe {
                let cmsg = nix::libc::CMSG_FIRSTHDR(&hdr);
                assert!(!cmsg.is_null(), "CMSG_FIRSTHDR returned null");
                (*cmsg).cmsg_level = nix::libc::SOL_SOCKET;
                (*cmsg).cmsg_type = nix::libc::SCM_RIGHTS;
                (*cmsg).cmsg_len = nix::libc::CMSG_LEN(fd_bytes as u32) as _;
                std::ptr::copy_nonoverlapping(
                    fds.as_ptr() as *const u8,
                    nix::libc::CMSG_DATA(cmsg),
                    fd_bytes,
                );
            }
        }

        let n = loop {
            // SAFETY: `sock_fd` is an open connected UnixStream and `hdr` references valid stack/vec memory.
            let rc = unsafe { nix::libc::sendmsg(sock_fd, &hdr, 0) };
            if rc >= 0 {
                break rc as usize;
            }
            let err = std::io::Error::last_os_error();
            if err.kind() == ErrorKind::Interrupted {
                continue;
            }
            return Err(DbusError::Io(err));
        };
        if n == 0 {
            return Err(DbusError::Io(std::io::Error::new(
                ErrorKind::WriteZero,
                "short write on D-Bus socket",
            )));
        }
        sent_fds = true;
        offset += n;
    }
    Ok(())
}

struct DbusReply {
    body: Vec<u8>,
}

struct ParsedMessage {
    msg_type: u8,
    reply_serial: Option<u32>,
    error_name: Option<String>,
    signature: Option<String>,
    body: Vec<u8>,
}

fn read_message(stream: &mut UnixStream) -> Result<ParsedMessage, DbusError> {
    let mut fixed = [0u8; 16];
    stream.read_exact(&mut fixed)?;
    let little_endian = match fixed[0] {
        b'l' => true,
        b'B' => false,
        other => {
            return Err(DbusError::Protocol(format!(
                "invalid D-Bus endianness byte: {other:#x}"
            )));
        }
    };
    let msg_type = fixed[1];
    let body_len = decode_u32(&fixed[4..8], little_endian) as usize;
    let fields_len = decode_u32(&fixed[12..16], little_endian) as usize;
    if body_len > 16 * 1024 * 1024 || fields_len > 1024 * 1024 {
        return Err(DbusError::Protocol("D-Bus message exceeds size limit".into()));
    }

    let header_unpadded = 16 + fields_len;
    let header_pad = (8 - (header_unpadded % 8)) % 8;
    let mut fields_and_pad = vec![0u8; fields_len + header_pad];
    stream.read_exact(&mut fields_and_pad)?;

    let mut body = vec![0u8; body_len];
    if body_len > 0 {
        stream.read_exact(&mut body)?;
    }

    let mut reply_serial = None;
    let mut error_name = None;
    let mut signature = None;

    let mut dec = Decoder::with_endian(&fields_and_pad[..fields_len], little_endian);
    while dec.pos < fields_len {
        dec.align(8)?;
        if dec.pos >= fields_len {
            break;
        }
        let code = dec.read_u8()?;
        let sig = dec.read_signature()?;
        match (code, sig.as_str()) {
            (HEADER_FIELD_REPLY_SERIAL, "u") => {
                reply_serial = Some(dec.read_u32()?);
            }
            (HEADER_FIELD_ERROR_NAME, "s") => {
                error_name = Some(dec.read_string()?);
            }
            (HEADER_FIELD_SIGNATURE, "g") => {
                signature = Some(dec.read_signature()?);
            }
            (_, "s") | (_, "o") => {
                let _ = dec.read_string()?;
            }
            (_, "g") => {
                let _ = dec.read_signature()?;
            }
            (_, "u") | (_, "h") | (_, "b") | (_, "i") => {
                let _ = dec.read_u32()?;
            }
            (_, "y") => {
                let _ = dec.read_u8()?;
            }
            (_, "t") | (_, "x") => {
                let _ = dec.read_u64()?;
            }
            (_, other) => {
                return Err(DbusError::Protocol(format!(
                    "unsupported D-Bus header field variant signature: {other}"
                )));
            }
        }
    }

    Ok(ParsedMessage {
        msg_type,
        reply_serial,
        error_name,
        signature,
        body,
    })
}

fn decode_u32(bytes: &[u8], little_endian: bool) -> u32 {
    let arr: [u8; 4] = bytes.try_into().expect("4 bytes");
    if little_endian {
        u32::from_le_bytes(arr)
    } else {
        u32::from_be_bytes(arr)
    }
}

#[allow(clippy::too_many_arguments)]
fn build_method_call(
    serial: u32,
    dest: &str,
    path: &str,
    iface: &str,
    member: &str,
    signature: &str,
    body: &[u8],
    unix_fds: u32,
) -> Vec<u8> {
    let mut enc = Encoder::new();
    enc.buf.push(b'l');
    enc.buf.push(MSG_TYPE_METHOD_CALL);
    enc.buf.push(0);
    enc.buf.push(1);
    enc.write_u32(body.len() as u32);
    enc.write_u32(serial);

    enc.write_array(8, |arr| {
        write_header_field(arr, HEADER_FIELD_PATH, "o", |e| e.write_string(path));
        write_header_field(arr, HEADER_FIELD_INTERFACE, "s", |e| e.write_string(iface));
        write_header_field(arr, HEADER_FIELD_MEMBER, "s", |e| e.write_string(member));
        write_header_field(arr, HEADER_FIELD_DESTINATION, "s", |e| e.write_string(dest));
        if !signature.is_empty() {
            write_header_field(arr, HEADER_FIELD_SIGNATURE, "g", |e| {
                e.write_signature(signature);
            });
        }
        if unix_fds > 0 {
            write_header_field(arr, HEADER_FIELD_UNIX_FDS, "u", |e| e.write_u32(unix_fds));
        }
    });
    enc.align(8);
    enc.buf.extend_from_slice(body);
    enc.buf
}

fn write_header_field<F: FnOnce(&mut Encoder)>(enc: &mut Encoder, code: u8, sig: &str, f: F) {
    enc.align(8);
    enc.write_u8(code);
    enc.write_signature(sig);
    f(enc);
}

fn write_prop_string(enc: &mut Encoder, name: &str, value: &str) {
    enc.align(8);
    enc.write_string(name);
    enc.write_signature("s");
    enc.write_string(value);
}

fn write_prop_u64(enc: &mut Encoder, name: &str, value: u64) {
    enc.align(8);
    enc.write_string(name);
    enc.write_signature("t");
    enc.write_u64(value);
}

fn write_prop_bool(enc: &mut Encoder, name: &str, value: bool) {
    enc.align(8);
    enc.write_string(name);
    enc.write_signature("b");
    enc.write_u32(u32::from(value));
}

fn write_prop_unix_fd(enc: &mut Encoder, name: &str, fd_index: u32) {
    enc.align(8);
    enc.write_string(name);
    enc.write_signature("h");
    enc.write_u32(fd_index);
}

fn write_prop_string_array(enc: &mut Encoder, name: &str, values: &[String]) {
    enc.align(8);
    enc.write_string(name);
    enc.write_signature("as");
    enc.write_array(4, |arr| {
        for item in values {
            arr.write_string(item);
        }
    });
}

fn write_prop_exec_start(enc: &mut Encoder, path: &str, argv: &[String], ignore_failure: bool) {
    enc.align(8);
    enc.write_string("ExecStart");
    enc.write_signature("a(sasb)");
    enc.write_array(8, |arr| {
        arr.align(8);
        arr.write_string(path);
        arr.write_array(4, |args_arr| {
            for arg in argv {
                args_arr.write_string(arg);
            }
        });
        arr.write_u32(u32::from(ignore_failure));
    });
}

struct Encoder {
    buf: Vec<u8>,
}

impl Encoder {
    fn new() -> Self {
        Self {
            buf: Vec::with_capacity(256),
        }
    }

    fn align(&mut self, boundary: usize) {
        let rem = self.buf.len() % boundary;
        if rem != 0 {
            self.buf.resize(self.buf.len() + (boundary - rem), 0);
        }
    }

    fn write_u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    fn write_u32(&mut self, v: u32) {
        self.align(4);
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn write_u64(&mut self, v: u64) {
        self.align(8);
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn write_string(&mut self, s: &str) {
        self.write_u32(s.len() as u32);
        self.buf.extend_from_slice(s.as_bytes());
        self.buf.push(0);
    }

    fn write_signature(&mut self, sig: &str) {
        self.write_u8(sig.len() as u8);
        self.buf.extend_from_slice(sig.as_bytes());
        self.buf.push(0);
    }

    fn write_array<F: FnOnce(&mut Encoder)>(&mut self, elem_align: usize, f: F) {
        self.align(4);
        let len_pos = self.buf.len();
        self.buf.extend_from_slice(&0u32.to_le_bytes());
        // D-Bus spec: pad to element alignment even when the array is empty.
        self.align(elem_align);
        let start = self.buf.len();
        f(self);
        let len = (self.buf.len() - start) as u32;
        self.buf[len_pos..len_pos + 4].copy_from_slice(&len.to_le_bytes());
    }
}

struct Decoder<'a> {
    buf: &'a [u8],
    pos: usize,
    little_endian: bool,
}

impl<'a> Decoder<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self::with_endian(buf, true)
    }

    fn with_endian(buf: &'a [u8], little_endian: bool) -> Self {
        Self {
            buf,
            pos: 0,
            little_endian,
        }
    }

    fn align(&mut self, boundary: usize) -> Result<(), DbusError> {
        let rem = self.pos % boundary;
        if rem != 0 {
            let next = self.pos + (boundary - rem);
            if next > self.buf.len() {
                return Err(DbusError::Protocol("unexpected EOF during alignment".into()));
            }
            self.pos = next;
        }
        Ok(())
    }

    fn read_u8(&mut self) -> Result<u8, DbusError> {
        if self.pos >= self.buf.len() {
            return Err(DbusError::Protocol("unexpected EOF reading u8".into()));
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    fn read_u32(&mut self) -> Result<u32, DbusError> {
        self.align(4)?;
        if self.pos + 4 > self.buf.len() {
            return Err(DbusError::Protocol("unexpected EOF reading u32".into()));
        }
        let v = decode_u32(&self.buf[self.pos..self.pos + 4], self.little_endian);
        self.pos += 4;
        Ok(v)
    }

    fn read_u64(&mut self) -> Result<u64, DbusError> {
        self.align(8)?;
        if self.pos + 8 > self.buf.len() {
            return Err(DbusError::Protocol("unexpected EOF reading u64".into()));
        }
        let arr: [u8; 8] = self.buf[self.pos..self.pos + 8].try_into().expect("8 bytes");
        self.pos += 8;
        Ok(if self.little_endian {
            u64::from_le_bytes(arr)
        } else {
            u64::from_be_bytes(arr)
        })
    }

    fn read_string(&mut self) -> Result<String, DbusError> {
        let len = self.read_u32()? as usize;
        if self.pos + len + 1 > self.buf.len() {
            return Err(DbusError::Protocol("unexpected EOF reading string".into()));
        }
        let slice = &self.buf[self.pos..self.pos + len];
        self.pos += len + 1;
        String::from_utf8(slice.to_vec())
            .map_err(|_| DbusError::Protocol("invalid UTF-8 string in D-Bus reply".into()))
    }

    fn read_signature(&mut self) -> Result<String, DbusError> {
        let len = self.read_u8()? as usize;
        if self.pos + len + 1 > self.buf.len() {
            return Err(DbusError::Protocol("unexpected EOF reading signature".into()));
        }
        let slice = &self.buf[self.pos..self.pos + len];
        self.pos += len + 1;
        String::from_utf8(slice.to_vec())
            .map_err(|_| DbusError::Protocol("invalid UTF-8 signature in D-Bus reply".into()))
    }
}
