use aho_corasick::AhoCorasick;
use anyhow::{Result, bail};
use futures::StreamExt;
use piying::{
    Actor,
    message::{Context, Message},
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::LazyLock,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio_util::codec::{FramedRead, LinesCodec};

const REDACTED: &str = "[REDACTED]";
const FLAGS: &[&str] = &[
    "--token",
    "--api-key",
    "--apikey",
    "--password",
    "--passwd",
    "--secret",
    "--auth",
    "--bearer",
    "--access-token",
    "--refresh-token",
    "-p",
    "--pass",
];
static SECRET_FLAGS: LazyLock<AhoCorasick> = LazyLock::new(|| {
    AhoCorasick::builder()
        .ascii_case_insensitive(true)
        .match_kind(aho_corasick::MatchKind::LeftmostLongest)
        .build(FLAGS)
        .expect("valid secret flags")
});
static INLINE_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
    r#"(?i)(?:\b(?:CANICODE_CLOUDFLARE_ACCESS_[\w-]*|CF_ACCESS_[\w-]*|CF-Access-[\w-]*|[\w-]+_(?:SECRET|TOKEN|KEY|PASSWORD))[\t ]*(?:=|:)[\t ]*|\b(?:Bearer|Basic)[\t ]+|(?:^|[\s'"])--?(?:token|api-key|apikey|password|passwd|secret|auth|bearer|access-token|refresh-token|pass|p)(?:=|[\t ]+)(?:(?:Bearer|Basic)[\t ]+)?)"#,
    r#"(?:"[^"]*"|'[^']*'|[^\s'"]+)|[a-z][a-z0-9+.-]*://[^/?#\s]+@|"#,
    r#"\b(?:sk-(?:ant-|proj-)?|gh[pousr]_|github_pat_|xox[bpar]-|AIza|AKIA)[a-z0-9_-]+"#
)).expect("valid secret patterns")
});
static SECRET_FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:CF-Access-[\w-]+|CF_ACCESS_[\w-]+|CANICODE_CLOUDFLARE_ACCESS_[\w-]+|[\w-]+_(?:SECRET|TOKEN|KEY|PASSWORD))(?:[:=]|$)")
        .expect("valid credential field")
});

pub fn scrub(value: &str) -> String {
    INLINE_SECRET.replace_all(value, REDACTED).into_owned()
}

pub fn scrub_argv<'a>(args: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut hide_next = false;
    args.into_iter()
        .map(|arg| {
            let scheme = arg.eq_ignore_ascii_case("bearer") || arg.eq_ignore_ascii_case("basic");
            if std::mem::take(&mut hide_next) {
                hide_next = scheme;
                return REDACTED.into();
            }
            if let Some(field) = SECRET_FIELD.find(arg) {
                hide_next = field.end() == arg.len();
                return REDACTED.into();
            }
            if let Some(flag) = SECRET_FLAGS.find(arg).filter(|m| m.start() == 0) {
                match &arg[flag.end()..] {
                    "" => {
                        hide_next = true;
                        return arg.into();
                    }
                    suffix if suffix.starts_with('=') => {
                        return format!("{}={REDACTED}", &arg[..flag.end()]);
                    }
                    _ => {}
                }
            }
            hide_next = scheme;
            scrub(arg)
        })
        .collect()
}

fn disabled_value(value: Option<&str>) -> bool {
    value.is_some_and(|s| s == "1" || s.eq_ignore_ascii_case("true"))
}
pub fn disabled() -> bool {
    disabled_value(
        std::env::var("CANICODE_DISABLE_PROCESS_MONITOR")
            .ok()
            .as_deref(),
    )
}

#[derive(Actor, Default)]
pub struct ProcessMonitorActor {
    system: System,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotRequest {
    pub root_pid: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct Snapshot {
    pub disabled: bool,
    pub processes: Vec<ProcessSample>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessSample {
    pub pid: u32,
    pub ppid: u32,
    pub start_time_ms: u64,
    pub run_time_ms: u64,
    pub name: String,
    pub command: String,
    pub argv: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub electron_role: Option<&'static str>,
    pub status: String,
    pub cpu_percent: f32,
    pub cpu_time_ms: u64,
    pub resident_bytes: u64,
    pub virtual_bytes: u64,
    pub io_read_bytes: u64,
    pub io_write_bytes: u64,
    pub io_semantics: &'static str,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct External {
    pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_time_ms: Option<u64>,
}

fn refresh(system: &mut System) {
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_cmd(UpdateKind::Always)
            .with_exe(UpdateKind::OnlyIfNotSet)
            .with_cpu()
            .with_memory()
            .with_disk_usage(),
    );
}

fn select(system: &System, root: Option<u32>, external: &[External]) -> Vec<ProcessSample> {
    let mut selected = HashSet::new();
    if let Some(root) = root {
        let mut children = HashMap::<_, Vec<_>>::new();
        for (pid, proc) in system.processes() {
            if let Some(parent) = proc.parent() {
                children.entry(parent).or_default().push(*pid);
            }
        }
        let mut queue = vec![Pid::from_u32(root)];
        queue.extend(external.iter().filter_map(|item| {
            let pid = Pid::from_u32(item.pid);
            let proc = system.process(pid)?;
            item.start_time_ms
                .is_none_or(|start| start.abs_diff(proc.start_time().saturating_mul(1000)) < 1000)
                .then_some(pid)
        }));
        while let Some(pid) = queue.pop() {
            if selected.insert(pid)
                && let Some(children) = children.remove(&pid)
            {
                queue.extend(children);
            }
        }
    }
    let mut result = Vec::new();
    for (pid, proc) in system.processes() {
        if root.is_some() && !selected.contains(pid) {
            continue;
        }
        let name = scrub(&proc.name().to_string_lossy());
        let executable = proc.exe()
            .and_then(std::path::Path::file_name)
            .and_then(std::ffi::OsStr::to_str)
            .filter(|name| !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c)))
            .unwrap_or("process");
        let (command, argv, electron_role) = process_labels(executable, proc.cmd());
        let disk = proc.disk_usage();
        result.push(ProcessSample {
            pid: pid.as_u32(),
            ppid: proc.parent().map_or(0, Pid::as_u32),
            start_time_ms: proc.start_time().saturating_mul(1000),
            run_time_ms: proc.run_time().saturating_mul(1000),
            name,
            command,
            argv,
            electron_role,
            status: proc.status().to_string(),
            cpu_percent: proc.cpu_usage(),
            cpu_time_ms: proc.accumulated_cpu_time(),
            resident_bytes: proc.memory(),
            virtual_bytes: proc.virtual_memory(),
            io_read_bytes: disk.total_read_bytes,
            io_write_bytes: disk.total_written_bytes,
            io_semantics: if cfg!(target_os = "windows") {
                "all-io"
            } else {
                "storage"
            },
        });
    }
    result.sort_unstable_by_key(|sample| sample.pid);
    result
}

fn process_labels(
    executable: &str,
    args: &[std::ffi::OsString],
) -> (String, Vec<String>, Option<&'static str>) {
    let exe = executable.strip_suffix(".exe").unwrap_or(executable);
    let electron_role = args.iter().skip(1).find_map(|arg| match arg.as_encoded_bytes() {
        b"--type=renderer" => Some("renderer"),
        b"--type=gpu-process" => Some("gpu"),
        _ => None,
    });
    let provider = if matches!(exe, "node" | "bun" | "deno") {
        args.iter().skip(1).find_map(|arg| {
            let stem = std::path::Path::new(arg).file_stem()?.to_str()?;
            ["codex", "claude", "cursor", "opencode", "grok", "antigravity", "gemini", "kiro", "pi", "muse-code", "fx"]
                .into_iter()
                .find(|name| stem == *name)
        })
    } else {
        None
    };
    let executable = scrub(executable);
    let mut argv = vec![executable];
    argv.extend(provider.map(str::to_owned));
    argv.extend(electron_role.map(str::to_owned));
    (argv.join(" "), argv, electron_role)
}

impl Message<SnapshotRequest> for ProcessMonitorActor {
    type Reply = Result<Snapshot>;
    async fn handle(
        &mut self,
        msg: SnapshotRequest,
        _: &mut Context<Self, Self::Reply>,
    ) -> Self::Reply {
        if disabled() {
            return Ok(Snapshot {
                disabled: true,
                processes: Vec::new(),
            });
        }
        let mut system = std::mem::take(&mut self.system);
        let (system, processes) = tokio::task::spawn_blocking(move || {
            refresh(&mut system);
            let processes = select(&system, msg.root_pid, &[]);
            (system, processes)
        })
        .await?;
        self.system = system;
        Ok(Snapshot {
            disabled: false,
            processes,
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Command {
    Configure {
        root_pid: u32,
        sample_interval_ms: u64,
        external_processes: Vec<External>,
    },
    SetExternalProcesses {
        processes: Vec<External>,
    },
    SetSampleInterval {
        sample_interval_ms: u64,
    },
    SetStreaming {
        enabled: bool,
    },
    SampleNow {
        request_id: String,
    },
    ProcessTable {
        request_id: String,
        #[serde(default)]
        identities: bool,
    },
    ReadHistory {
        request_id: String,
        window_ms: u64,
    },
    MemoryPressure {
        request_id: String,
    },
    Shutdown,
}

#[derive(Deserialize)]
struct Envelope {
    version: u8,
    #[serde(flatten)]
    command: Command,
}

struct ResourceMonitor {
    system: Option<System>,
    external: Vec<External>,
    history: VecDeque<(u64, Vec<u8>)>,
    history_bytes: usize,
    root_pid: Option<u32>,
    period: Option<Duration>,
    next: Option<tokio::time::Instant>,
    streaming: bool,
    sequence: u64,
}

impl ResourceMonitor {
    fn new(disabled: bool) -> Self {
        Self {
            system: (!disabled).then(System::new),
            external: Vec::new(),
            history: VecDeque::new(),
            history_bytes: 0,
            root_pid: None,
            period: None,
            next: None,
            streaming: true,
            sequence: 0,
        }
    }

    fn schedule(&mut self) {
        self.next = if self.system.is_some() && self.root_pid.is_some() {
            self.period
                .map(|period| tokio::time::Instant::now() + period)
        } else {
            None
        };
    }

    fn set_interval(&mut self, ms: u64) {
        self.period = (ms != 0).then(|| Duration::from_millis(ms.clamp(250, 300_000)));
        self.schedule();
    }

    async fn sample(
        &mut self,
        request_id: Option<String>,
        out: &mut (impl AsyncWrite + Unpin),
    ) -> Result<()> {
        let start = Instant::now();
        let sampled_at = now();
        let mut count = 0;
        let mut processes = Vec::new();
        let disabled = self.system.is_none();
        if let Some(mut system) = self.system.take() {
            let root = self.root_pid.or(Some(std::process::id()));
            let external = self.external.clone();
            let (refreshed, selected) = tokio::task::spawn_blocking(move || {
                refresh(&mut system);
                let selected = select(&system, root, &external);
                (system, selected)
            })
            .await?;
            count = refreshed.processes().len();
            processes = selected;
            self.system = Some(refreshed);
        }
        self.sequence += 1;
        let mut event = json!({"version":3,"type":"snapshot","sequence":self.sequence,"sampledAtUnixMs":sampled_at,
            "collectionDurationMicros":start.elapsed().as_micros(),"scannedProcessCount":count,"retainedProcessCount":processes.len(),
            "inaccessibleProcessCount":0,"externalProcesses":self.external,"processes":processes,"disabled":disabled});
        let encoded = serde_json::to_vec(&event)?;
        const MAX_HISTORY_BYTES: usize = 8 * 1024 * 1024;
        if encoded.len() <= MAX_HISTORY_BYTES {
            while self.history_bytes + encoded.len() > MAX_HISTORY_BYTES
                || self.history.len() >= 160
            {
                if let Some((_, old)) = self.history.pop_front() {
                    self.history_bytes -= old.len();
                }
            }
            self.history_bytes += encoded.len();
            self.history.push_back((sampled_at, encoded));
        }
        if let Some(id) = request_id {
            event["requestId"] = json!(id);
            send(out, event).await?;
        } else if self.streaming {
            if let Some((_, encoded)) = self.history.back().filter(|(at, _)| *at == sampled_at) {
                send_bytes(out, encoded).await?;
            } else {
                send(out, event).await?;
            }
        }
        Ok(())
    }

    async fn process_table(
        &mut self,
        request_id: String,
        identities: bool,
        out: &mut (impl AsyncWrite + Unpin),
    ) -> Result<()> {
        let mut rows = Vec::new();
        if let Some(mut system) = self.system.take() {
            let (refreshed, table) = tokio::task::spawn_blocking(move || {
                system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
                let table = system.processes().values()
                    .filter_map(|proc| process_table_row(proc, identities))
                    .collect();
                (system, table)
            }).await?;
            self.system = Some(refreshed);
            rows = table;
        }
        send(
            out,
            json!({"version":3,"type":"processTable","requestId":request_id,"processes":rows}),
        )
        .await
    }
}

fn process_table_row(proc: &sysinfo::Process, identities: bool) -> Option<Value> {
    #[cfg(target_os = "macos")]
    if identities {
        let info = crate::darwin_process::bsd_info(proc.pid().as_u32())?;
        let name = info.pbi_comm.map(|byte| byte as u8);
        let name = std::ffi::CStr::from_bytes_until_nul(&name).map_or(name.as_slice(), std::ffi::CStr::to_bytes);
        return Some(json!({
            "pid": info.pbi_pid, "ppid": info.pbi_ppid, "pgid": info.pbi_pgid,
            "startTimeMicros": crate::darwin_process::start_time_micros(&info),
            "name": scrub(&String::from_utf8_lossy(name))
        }));
    }
    let row = json!({
        "pid": proc.pid().as_u32(), "ppid": proc.parent().map_or(0, Pid::as_u32),
        "name": scrub(&proc.name().to_string_lossy())
    });
    #[cfg(not(target_os = "macos"))]
    let row = if identities {
        let mut row = row;
        row["startTimeMicros"] = json!(proc.start_time().saturating_mul(1_000_000));
        #[cfg(unix)]
        if let Ok(pid) = i32::try_from(proc.pid().as_u32())
            && let Ok(pgid) = nix::unistd::getpgid(Some(nix::unistd::Pid::from_raw(pid)))
        {
            row["pgid"] = json!(pgid.as_raw());
        }
        row
    } else {
        row
    };
    Some(row)
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn send(out: &mut (impl AsyncWrite + Unpin), event: Value) -> Result<()> {
    send_bytes(out, &serde_json::to_vec(&event)?).await
}

async fn send_bytes(out: &mut (impl AsyncWrite + Unpin), bytes: &[u8]) -> Result<()> {
    out.write_all(bytes).await?;
    out.write_all(b"\n").await?;
    out.flush().await?;
    Ok(())
}

pub async fn resource_monitor() -> Result<()> {
    let mut monitor = ResourceMonitor::new(disabled());
    let active = monitor.system.is_some();
    let mut input = FramedRead::new(
        tokio::io::stdin(),
        LinesCodec::new_with_max_length(1024 * 1024),
    );
    let mut out = tokio::io::stdout();
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    };
    send(&mut out, json!({"version":3,"type":"hello","sidecarVersion":env!("CARGO_PKG_VERSION"),"sidecarPid":std::process::id(),"platform":platform,"arch":arch,
        "capabilities":{"cumulativeCpuTime":active,"currentCpuPercent":active,"residentMemory":active,"virtualMemory":active,"ioBytes":active,"processStartTime":active,"processTree":active,"processIdentities":active},"disabled":!active})).await?;
    loop {
        let next = monitor.next;
        tokio::select! {
            msg = input.next() => {
                let Some(line) = msg else { break; };
                let envelope = line.ok().and_then(|line| serde_json::from_str::<Envelope>(&line).ok());
                let Some(Envelope { version: 3, command }) = envelope else {
                    send(&mut out, json!({"version":3,"type":"error","code":"invalid_command","message":"Expected a Protocol 3 command","recoverable":true})).await?;
                    continue;
                };
                match command {
                    Command::Configure { root_pid, sample_interval_ms, external_processes } => {
                        if root_pid == 0 { bail!("resource monitor root PID must be positive"); }
                        monitor.root_pid = Some(root_pid); monitor.external = external_processes; monitor.set_interval(sample_interval_ms);
                    },
                    Command::SetExternalProcesses { processes } => monitor.external = processes,
                    Command::SetSampleInterval { sample_interval_ms } => monitor.set_interval(sample_interval_ms),
                    Command::SetStreaming { enabled } => monitor.streaming = enabled,
                    Command::SampleNow { request_id } => monitor.sample(Some(request_id), &mut out).await?,
                    Command::ProcessTable { request_id, identities } => monitor.process_table(request_id, identities, &mut out).await?,
                    Command::ReadHistory { request_id, window_ms } => {
                        let since = now().saturating_sub(window_ms);
                        for (_, sample) in monitor.history.iter().filter(|(at, _)| *at >= since) {
                            let sample = serde_json::from_slice::<Value>(sample)?;
                            send(&mut out, json!({"version":3,"type":"historyChunk","requestId":request_id,"done":false,"snapshots":[sample]})).await?;
                        }
                        send(&mut out, json!({"version":3,"type":"historyChunk","requestId":request_id,"done":true,"snapshots":[]})).await?;
                    },
                    Command::MemoryPressure { request_id } => send(&mut out, json!({"version":3,"type":"memoryPressure","requestId":request_id,"level":memory_pressure(active)})).await?,
                    Command::Shutdown => break,
                }
            },
            () = async { if let Some(deadline) = next { tokio::time::sleep_until(deadline).await; } else { std::future::pending::<()>().await; } } => {
                monitor.sample(None, &mut out).await?;
                monitor.schedule();
            }
        }
    }
    Ok(())
}

fn memory_pressure(active: bool) -> Option<u32> {
    if !active || !cfg!(target_os = "macos") {
        return None;
    }
    let output = std::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "kern.memorystatus_vm_pressure_level"])
        .output()
        .ok()?;
    output.status.success().then_some(())?;
    let level = std::str::from_utf8(&output.stdout)
        .ok()?
        .trim()
        .parse()
        .ok()?;
    matches!(level, 1 | 2 | 4).then_some(level)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_all_secret_forms_before_formatting() {
        for flag in FLAGS {
            for args in [
                vec![flag.to_string(), "synthetic value".into()],
                vec![format!("{flag}=synthetic value")],
            ] {
                assert!(
                    !scrub_argv(args.iter().map(String::as_str))
                        .join(" ")
                        .contains("synthetic"),
                    "{flag}"
                );
            }
        }
        for pattern in [
            "Bearer synthetic",
            "Basic synthetic",
            "sk-synthetic",
            "sk-ant-synthetic",
            "sk-proj-synthetic",
            "ghp_synthetic",
            "gho_synthetic",
            "ghu_synthetic",
            "ghs_synthetic",
            "ghr_synthetic",
            "github_pat_synthetic",
            "xoxb-synthetic",
            "xoxp-synthetic",
            "xoxa-synthetic",
            "xoxr-synthetic",
            "AIzasynthetic",
            "AKIAsynthetic",
            "ANTHROPIC_API_KEY=synthetic",
            "OPENAI_API_KEY=synthetic",
            "T3CODE_TOKEN=synthetic",
            "CANICODE_TOKEN=synthetic",
            "CF_ACCESS_CLIENT_SECRET=synthetic",
            "CANICODE_CLOUDFLARE_ACCESS_CLIENT_SECRET='synthetic spaces'",
            "CF_ACCESS_CLIENT_ID=synthetic",
            "CF-Access-Client-Secret: synthetic",
            "CF-Access-Client-Id=synthetic",
            "CUSTOM_SECRET=synthetic",
            "CUSTOM_TOKEN=synthetic",
            "CUSTOM_KEY=synthetic",
            "CUSTOM_PASSWORD=synthetic",
            "https://synthetic:secret@example.test",
            "sh -c '--token synthetic'",
            "sh -c '--auth Bearer synthetic'",
            "--refresh-token='synthetic spaces'",
        ] {
            assert!(!scrub(pattern).contains("synthetic"), "{pattern}");
        }
        assert_eq!(
            scrub_argv(["git", "--name", "hello", "Bearer", "synthetic"]),
            ["git", "--name", "hello", "Bearer", REDACTED]
        );
        assert_eq!(
            scrub_argv(["client", "--auth", "Bearer", "synthetic"]),
            ["client", "--auth", REDACTED, REDACTED]
        );
        assert_eq!(
            scrub_argv(["client", "CF-Access-Client-Secret:", "synthetic"]),
            ["client", REDACTED, REDACTED]
        );
        assert_eq!(
            scrub_argv(["client", "CUSTOM_SECRET=synthetic spaces", "--name", "safe"]),
            ["client", REDACTED, "--name", "safe"]
        );
    }

    #[test]
    fn process_labels_keep_only_executable_and_recognized_labels() {
        let (command, argv, role) = process_labels(
            "node",
            &["not-the-executable", "/opt/cli/claude.js", "--type=renderer", "--anything=secret"]
                .map(Into::into),
        );
        assert_eq!(command, "node claude renderer");
        assert_eq!(argv, ["node", "claude", "renderer"]);
        assert_eq!(role, Some("renderer"));
    }

    #[test]
    fn disabled_configuration_does_not_create_sampler() {
        for value in ["1", "true", "TRUE"] {
            assert!(
                ResourceMonitor::new(disabled_value(Some(value)))
                    .system
                    .is_none()
            );
        }
        assert!(
            ResourceMonitor::new(disabled_value(Some("0")))
                .system
                .is_some()
        );
    }
}
