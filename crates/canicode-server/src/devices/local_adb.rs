//! Local ADB `DeviceTransport` implementation (`LocalAdbTransport`).

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use tokio::process::Command;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::traits::{DeviceStreamHandle, DeviceTransport, DeviceTransportFrame, ProjectId, TraitError};

use super::{
    AdbDeviceDescriptor, AdbExecResult, DeviceCommandRunner, parse_adb_devices_output,
    validate_adb_serial, validate_channel_name,
};

#[derive(Clone, Debug)]
pub struct LocalAdbConfig {
    pub adb_bin: PathBuf,
    pub timeout: Duration,
    pub env: BTreeMap<String, String>,
}

impl Default for LocalAdbConfig {
    fn default() -> Self {
        Self {
            adb_bin: resolve_default_adb_bin(),
            timeout: Duration::from_secs(15),
            env: BTreeMap::new(),
        }
    }
}

pub fn resolve_default_adb_bin() -> PathBuf {
    for key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Ok(sdk) = std::env::var(key) {
            let trimmed = sdk.trim();
            if !trimmed.is_empty() {
                let candidate = PathBuf::from(trimmed).join("platform-tools").join("adb");
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
    }
    PathBuf::from("adb")
}

struct ActiveStream {
    handle: DeviceStreamHandle,
    frames_sent: u64,
}

/// Local host ADB implementation of [`DeviceTransport`].
pub struct LocalAdbTransport {
    config: LocalAdbConfig,
    runner: Arc<dyn DeviceCommandRunner>,
    streams: Mutex<BTreeMap<String, ActiveStream>>,
    last_frames: Mutex<Vec<(String, DeviceTransportFrame)>>,
}

impl LocalAdbTransport {
    pub fn new(config: LocalAdbConfig) -> Self {
        Self::with_runner(config, Arc::new(TokioLocalRunner))
    }

    pub fn with_runner(config: LocalAdbConfig, runner: Arc<dyn DeviceCommandRunner>) -> Self {
        Self {
            config,
            runner,
            streams: Mutex::new(BTreeMap::new()),
            last_frames: Mutex::new(Vec::new()),
        }
    }

    pub fn adb_bin(&self) -> &PathBuf {
        &self.config.adb_bin
    }

    /// Runs `adb version` locally without starting or reconfiguring any adb daemon.
    pub async fn probe_platform_tools_major_version(&self) -> Result<u32, TraitError> {
        let out = self
            .runner
            .run(
                &self.config.adb_bin.to_string_lossy(),
                &["version".to_string()],
                &self.config.env,
                Duration::from_secs(3),
            )
            .await?;
        if out.exit_code != 0 {
            return Err(TraitError::Unavailable(format!(
                "adb version exited with code {}",
                out.exit_code
            )));
        }
        parse_adb_major_version(&out.stdout).ok_or_else(|| {
            TraitError::Unavailable("could not parse adb platform-tools version".to_string())
        })
    }

    /// Lists devices currently visible to local ADB (`adb devices -l`).
    pub async fn list_devices(&self) -> Result<Vec<AdbDeviceDescriptor>, TraitError> {
        let out = self
            .runner
            .run(
                &self.config.adb_bin.to_string_lossy(),
                &["devices".to_string(), "-l".to_string()],
                &self.config.env,
                self.config.timeout,
            )
            .await?;
        if out.exit_code != 0 {
            return Err(TraitError::Unavailable(format!(
                "adb devices failed (exit {}): {}",
                out.exit_code,
                out.stderr.trim()
            )));
        }
        Ok(parse_adb_devices_output(&out.stdout))
    }

    /// Executes an ADB command targeting one validated device serial (`adb -s <serial> <args...>`).
    pub async fn exec_device(
        &self,
        device_id: &str,
        args: &[String],
    ) -> Result<AdbExecResult, TraitError> {
        validate_adb_serial(device_id)?;
        let mut full_args = Vec::with_capacity(args.len() + 2);
        full_args.push("-s".to_string());
        full_args.push(device_id.to_string());
        full_args.extend(args.iter().cloned());
        self.runner
            .run(
                &self.config.adb_bin.to_string_lossy(),
                &full_args,
                &self.config.env,
                self.config.timeout,
            )
            .await
    }

    pub async fn active_stream_count(&self) -> usize {
        self.streams.lock().await.len()
    }

    pub async fn recorded_frames(&self) -> Vec<(String, DeviceTransportFrame)> {
        self.last_frames.lock().await.clone()
    }
}

pub fn parse_adb_major_version(output: &str) -> Option<u32> {
    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("Version ") {
            let major = rest.split('.').next()?;
            return major.parse::<u32>().ok();
        }
    }
    None
}

#[async_trait]
impl DeviceTransport for LocalAdbTransport {
    async fn send_frame(
        &self,
        device_id: &str,
        frame: DeviceTransportFrame,
    ) -> Result<(), TraitError> {
        validate_adb_serial(device_id)?;
        validate_channel_name(&frame.channel)?;

        if frame.channel == "shell" {
            let cmd_str = std::str::from_utf8(&frame.payload).map_err(|_| {
                TraitError::InvalidArgument("shell frame payload must be valid UTF-8".to_string())
            })?;
            let out = self
                .exec_device(device_id, &["shell".to_string(), cmd_str.to_string()])
                .await?;
            if out.exit_code != 0 {
                return Err(TraitError::Internal(format!(
                    "local adb shell exited with {}: {}",
                    out.exit_code,
                    out.stderr.trim()
                )));
            }
        } else if frame.channel == "control" {
            if !self.is_connected(device_id).await {
                return Err(TraitError::Unavailable(format!(
                    "device {device_id} is not connected on local ADB"
                )));
            }
        }

        {
            let mut streams = self.streams.lock().await;
            for stream in streams.values_mut() {
                if stream.handle.device_id == device_id {
                    stream.frames_sent += 1;
                }
            }
        }
        self.last_frames
            .lock()
            .await
            .push((device_id.to_string(), frame));
        Ok(())
    }

    async fn open_stream(
        &self,
        device_id: &str,
        project_id: &ProjectId,
    ) -> Result<DeviceStreamHandle, TraitError> {
        validate_adb_serial(device_id)?;
        if !self.is_connected(device_id).await {
            return Err(TraitError::Unavailable(format!(
                "device {device_id} is not online on local ADB"
            )));
        }
        let handle = DeviceStreamHandle {
            stream_id: format!("local-adb-{}", Uuid::new_v4()),
            device_id: device_id.to_string(),
            project_id: project_id.clone(),
        };
        self.streams.lock().await.insert(
            handle.stream_id.clone(),
            ActiveStream {
                handle: handle.clone(),
                frames_sent: 0,
            },
        );
        Ok(handle)
    }

    async fn close_stream(&self, stream_id: &str) -> Result<(), TraitError> {
        self.streams
            .lock()
            .await
            .remove(stream_id)
            .map(|_| ())
            .ok_or_else(|| TraitError::NotFound(format!("device stream {stream_id}")))
    }

    async fn is_connected(&self, device_id: &str) -> bool {
        if validate_adb_serial(device_id).is_err() {
            return false;
        }
        match self.list_devices().await {
            Ok(devices) => devices
                .iter()
                .any(|d| d.serial == device_id && d.state == "device"),
            Err(_) => false,
        }
    }
}

struct TokioLocalRunner;

#[async_trait]
impl DeviceCommandRunner for TokioLocalRunner {
    async fn run(
        &self,
        program: &str,
        args: &[String],
        env: &BTreeMap<String, String>,
        timeout: Duration,
    ) -> Result<AdbExecResult, TraitError> {
        let mut cmd = Command::new(program);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in env {
            cmd.env(k, v);
        }
        let output = tokio::time::timeout(timeout, cmd.output())
            .await
            .map_err(|_| TraitError::Unavailable(format!("command timed out: {program}")))?
            .map_err(|e| TraitError::Unavailable(format!("failed to execute {program}: {e}")))?;

        Ok(AdbExecResult {
            exit_code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }
}
