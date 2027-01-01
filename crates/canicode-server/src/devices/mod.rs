//! Cleanly separated device transport subsystem (`LocalAdb` and `SshAdb`).
//!
//! Implements [`crate::traits::DeviceTransport`] with zero imports from `orchestration/`
//! and zero coupling to `/api/android-share` security state.

pub mod local_adb;
pub mod ssh_adb;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::traits::{DeviceTransport, TraitError};

pub use local_adb::{LocalAdbConfig, LocalAdbTransport, parse_adb_major_version, resolve_default_adb_bin};
pub use ssh_adb::{SshAdbConfig, SshAdbTransport, posix_shell_quote, validate_ssh_target};

/// Output of one ADB or SSH-ADB command execution.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdbExecResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Abstract process runner allowing deterministic unit tests of `LocalAdb` and `SshAdb`.
#[async_trait]
pub trait DeviceCommandRunner: Send + Sync {
    async fn run(
        &self,
        program: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> Result<AdbExecResult, TraitError>;
}

/// One device parsed from `adb devices -l`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbDeviceDescriptor {
    pub serial: String,
    pub state: String,
    pub model: Option<String>,
    pub product: Option<String>,
    pub transport_id: Option<String>,
}

/// Validates an ADB device serial (USB serial or `host:port`) against option/control injection.
pub fn validate_adb_serial(serial: &str) -> Result<(), TraitError> {
    if serial.is_empty() || serial.len() > 128 {
        return Err(TraitError::InvalidArgument(
            "ADB device serial must be 1..=128 characters".to_string(),
        ));
    }
    if serial.starts_with('-') {
        return Err(TraitError::InvalidArgument(
            "ADB device serial must not start with '-'".to_string(),
        ));
    }
    if !serial
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '[' | ']'))
    {
        return Err(TraitError::InvalidArgument(format!(
            "ADB device serial contains invalid characters: {serial}"
        )));
    }
    Ok(())
}

/// Validates a `DeviceTransportFrame` logical channel name.
pub fn validate_channel_name(channel: &str) -> Result<(), TraitError> {
    if channel.is_empty() || channel.len() > 64 {
        return Err(TraitError::InvalidArgument(
            "device transport channel must be 1..=64 characters".to_string(),
        ));
    }
    if !channel
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':'))
    {
        return Err(TraitError::InvalidArgument(format!(
            "invalid device transport channel: {channel}"
        )));
    }
    Ok(())
}

/// Parses standard `adb devices -l` output.
pub fn parse_adb_devices_output(output: &str) -> Vec<AdbDeviceDescriptor> {
    let mut devices = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("List of devices attached")
            || trimmed.starts_with('*')
        {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(serial) = parts.next() else {
            continue;
        };
        let Some(state) = parts.next() else {
            continue;
        };
        let mut model = None;
        let mut product = None;
        let mut transport_id = None;
        for token in parts {
            if let Some(v) = token.strip_prefix("model:") {
                model = Some(v.to_string());
            } else if let Some(v) = token.strip_prefix("product:") {
                product = Some(v.to_string());
            } else if let Some(v) = token.strip_prefix("transport_id:") {
                transport_id = Some(v.to_string());
            }
        }
        devices.push(AdbDeviceDescriptor {
            serial: serial.to_string(),
            state: state.to_string(),
            model,
            product,
            transport_id,
        });
    }
    devices
}

/// Host-keyed registry of [`DeviceTransport`] implementations (`LocalAdb`, `SshAdb`, etc.).
#[derive(Default)]
pub struct DeviceTransportRegistry {
    transports: BTreeMap<String, Arc<dyn DeviceTransport>>,
}

impl DeviceTransportRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, host_id: impl Into<String>, transport: Arc<dyn DeviceTransport>) {
        self.transports.insert(host_id.into(), transport);
    }

    pub fn get(&self, host_id: &str) -> Option<&Arc<dyn DeviceTransport>> {
        self.transports.get(host_id)
    }

    pub fn host_ids(&self) -> Vec<String> {
        self.transports.keys().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::{DeviceTransportFrame, ProjectId};
    use tokio::sync::Mutex;

    struct FakeRunner {
        calls: Mutex<Vec<(String, Vec<String>)>>,
        stdout: String,
        exit_code: i32,
    }

    impl FakeRunner {
        fn new(stdout: &str) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                stdout: stdout.to_string(),
                exit_code: 0,
            })
        }
    }

    #[async_trait]
    impl DeviceCommandRunner for FakeRunner {
        async fn run(
            &self,
            program: &str,
            args: &[String],
            _env: &BTreeMap<String, String>,
            _timeout: Duration,
        ) -> Result<AdbExecResult, TraitError> {
            self.calls
                .lock()
                .await
                .push((program.to_string(), args.to_vec()));
            Ok(AdbExecResult {
                exit_code: self.exit_code,
                stdout: self.stdout.clone(),
                stderr: String::new(),
            })
        }
    }

    #[tokio::test]
    async fn local_adb_implements_device_transport_trait() {
        let runner = FakeRunner::new(
            "List of devices attached\n\
             emulator-5554          device product:sdk_gphone model:Pixel_9 transport_id:1\n\
             10.0.0.5:5555          offline\n",
        );
        let transport = LocalAdbTransport::with_runner(LocalAdbConfig::default(), runner.clone());

        assert!(transport.is_connected("emulator-5554").await);
        assert!(!transport.is_connected("10.0.0.5:5555").await);
        assert!(!transport.is_connected("--evil").await);

        let stream = transport
            .open_stream("emulator-5554", &ProjectId::new("proj-1"))
            .await
            .unwrap();
        assert_eq!(stream.device_id, "emulator-5554");
        assert_eq!(transport.active_stream_count().await, 1);

        transport
            .send_frame(
                "emulator-5554",
                DeviceTransportFrame {
                    channel: "shell".to_string(),
                    payload: b"getprop ro.build.version.release".to_vec(),
                },
            )
            .await
            .unwrap();

        transport.close_stream(&stream.stream_id).await.unwrap();
        assert_eq!(transport.active_stream_count().await, 0);
        assert!(transport.close_stream(&stream.stream_id).await.is_err());
    }

    #[tokio::test]
    async fn ssh_adb_implements_device_transport_and_rejects_injection() {
        assert!(SshAdbConfig::new("-oProxyCommand=evil").is_err());
        assert!(SshAdbConfig::new("user@host;id").is_err());

        let runner = FakeRunner::new(
            "List of devices attached\n\
             R58M123456A            device model:Pixel_8 transport_id:3\n",
        );
        let cfg = SshAdbConfig::new("can@nomad").unwrap();
        let transport = SshAdbTransport::with_runner(cfg, runner.clone());

        let argv = transport.build_ssh_argv(&["-s".into(), "R58M123456A".into(), "shell".into(), "id".into()]);
        assert!(argv.contains(&"BatchMode=yes".to_string()));
        assert!(argv.contains(&"--".to_string()));
        assert!(argv.last().unwrap().contains("'adb' '-s' 'R58M123456A' 'shell' 'id'"));

        assert!(transport.is_connected("R58M123456A").await);
        let handle = transport
            .open_stream("R58M123456A", &ProjectId::new("proj-mobile"))
            .await
            .unwrap();
        transport
            .send_frame(
                "R58M123456A",
                DeviceTransportFrame {
                    channel: "shell".to_string(),
                    payload: b"pm list packages".to_vec(),
                },
            )
            .await
            .unwrap();
        transport.close_stream(&handle.stream_id).await.unwrap();
    }

    #[test]
    fn parse_adb_version_major() {
        let sample = "Android Debug Bridge version 1.0.41\nVersion 35.0.2-12147458\n";
        assert_eq!(parse_adb_major_version(sample), Some(35));
    }
}
