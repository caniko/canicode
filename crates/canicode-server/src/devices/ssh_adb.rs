//! Remote SSH-tunneled ADB `DeviceTransport` implementation (`SshAdbTransport`).
//!
//! Designed for future remote phone deploy/test commands over SSH without touching
//! `/api/android-share` security invariants.

use std::collections::BTreeMap;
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
pub struct SshAdbConfig {
    pub ssh_bin: String,
    pub target: String,
    pub port: Option<u16>,
    pub remote_adb_bin: String,
    pub connect_timeout_secs: u16,
    pub command_timeout: Duration,
    pub identity_file: Option<String>,
    pub extra_ssh_options: Vec<String>,
}

impl SshAdbConfig {
    pub fn new(target: impl Into<String>) -> Result<Self, TraitError> {
        let target = target.into().trim().to_string();
        validate_ssh_target(&target)?;
        Ok(Self {
            ssh_bin: "ssh".to_string(),
            target,
            port: None,
            remote_adb_bin: "adb".to_string(),
            connect_timeout_secs: 5,
            command_timeout: Duration::from_secs(20),
            identity_file: None,
            extra_ssh_options: Vec::new(),
        })
    }
}

/// Validates an SSH destination (`user@host` or `host`) against flag/control injection.
pub fn validate_ssh_target(target: &str) -> Result<(), TraitError> {
    if target.is_empty() || target.len() > 255 {
        return Err(TraitError::InvalidArgument(
            "SSH target must be 1..=255 characters".to_string(),
        ));
    }
    if target.starts_with('-') {
        return Err(TraitError::InvalidArgument(
            "SSH target must not start with '-'".to_string(),
        ));
    }
    if target
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, ';' | '|' | '&' | '$' | '`'))
    {
        return Err(TraitError::InvalidArgument(
            "SSH target contains forbidden characters".to_string(),
        ));
    }
    Ok(())
}

/// POSIX single-quote escaping for remote shell invocation over SSH.
pub fn posix_shell_quote(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', "'\\''"))
}

struct ActiveSshStream {
    handle: DeviceStreamHandle,
    frames_sent: u64,
}

/// Remote SSH-wrapped ADB implementation of [`DeviceTransport`].
pub struct SshAdbTransport {
    config: SshAdbConfig,
    runner: Arc<dyn DeviceCommandRunner>,
    streams: Mutex<BTreeMap<String, ActiveSshStream>>,
}

impl SshAdbTransport {
    pub fn new(config: SshAdbConfig) -> Result<Self, TraitError> {
        validate_ssh_target(&config.target)?;
        Ok(Self::with_runner(config, Arc::new(TokioSshRunner)))
    }

    pub fn with_runner(config: SshAdbConfig, runner: Arc<dyn DeviceCommandRunner>) -> Self {
        Self {
            config,
            runner,
            streams: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn target(&self) -> &str {
        &self.config.target
    }

    /// Builds non-interactive SSH argv with `--` separating options from destination.
    pub fn build_ssh_argv(&self, remote_adb_args: &[String]) -> Vec<String> {
        let mut argv = vec![
            "-o".to_string(),
            "BatchMode=yes".to_string(),
            "-o".to_string(),
            format!("ConnectTimeout={}", self.config.connect_timeout_secs),
            "-o".to_string(),
            "StrictHostKeyChecking=accept-new".to_string(),
        ];
        if let Some(port) = self.config.port {
            argv.push("-p".to_string());
            argv.push(port.to_string());
        }
        if let Some(ref key) = self.config.identity_file {
            argv.push("-i".to_string());
            argv.push(key.clone());
        }
        for opt in &self.config.extra_ssh_options {
            argv.push("-o".to_string());
            argv.push(opt.clone());
        }
        argv.push("--".to_string());
        argv.push(self.config.target.clone());

        let mut remote_parts = Vec::with_capacity(remote_adb_args.len() + 1);
        remote_parts.push(posix_shell_quote(&self.config.remote_adb_bin));
        for a in remote_adb_args {
            remote_parts.push(posix_shell_quote(a));
        }
        argv.push(remote_parts.join(" "));
        argv
    }

    pub async fn list_devices(&self) -> Result<Vec<AdbDeviceDescriptor>, TraitError> {
        let argv = self.build_ssh_argv(&["devices".to_string(), "-l".to_string()]);
        let out = self
            .runner
            .run(
                &self.config.ssh_bin,
                &argv,
                &BTreeMap::new(),
                self.config.command_timeout,
            )
            .await?;
        if out.exit_code != 0 {
            return Err(TraitError::Unavailable(format!(
                "remote ssh adb devices failed on {} (exit {}): {}",
                self.config.target,
                out.exit_code,
                out.stderr.trim()
            )));
        }
        Ok(parse_adb_devices_output(&out.stdout))
    }

    pub async fn exec_device(
        &self,
        device_id: &str,
        args: &[String],
    ) -> Result<AdbExecResult, TraitError> {
        validate_adb_serial(device_id)?;
        let mut adb_args = Vec::with_capacity(args.len() + 2);
        adb_args.push("-s".to_string());
        adb_args.push(device_id.to_string());
        adb_args.extend(args.iter().cloned());
        let argv = self.build_ssh_argv(&adb_args);
        self.runner
            .run(
                &self.config.ssh_bin,
                &argv,
                &BTreeMap::new(),
                self.config.command_timeout,
            )
            .await
    }

    pub async fn active_stream_count(&self) -> usize {
        self.streams.lock().await.len()
    }
}

#[async_trait]
impl DeviceTransport for SshAdbTransport {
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
                    "remote ssh adb shell exited with {}: {}",
                    out.exit_code,
                    out.stderr.trim()
                )));
            }
        } else if frame.channel == "control" && !self.is_connected(device_id).await {
            return Err(TraitError::Unavailable(format!(
                "device {device_id} is not connected on SSH host {}",
                self.config.target
            )));
        }

        let mut streams = self.streams.lock().await;
        for stream in streams.values_mut() {
            if stream.handle.device_id == device_id {
                stream.frames_sent += 1;
            }
        }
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
                "device {device_id} is not online on SSH host {}",
                self.config.target
            )));
        }
        let handle = DeviceStreamHandle {
            stream_id: format!("ssh-adb-{}", Uuid::new_v4()),
            device_id: device_id.to_string(),
            project_id: project_id.clone(),
        };
        self.streams.lock().await.insert(
            handle.stream_id.clone(),
            ActiveSshStream {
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

struct TokioSshRunner;

#[async_trait]
impl DeviceCommandRunner for TokioSshRunner {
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
            .map_err(|_| TraitError::Unavailable(format!("SSH command timed out: {program}")))?
            .map_err(|e| TraitError::Unavailable(format!("failed to execute {program}: {e}")))?;

        Ok(AdbExecResult {
            exit_code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        })
    }
}
