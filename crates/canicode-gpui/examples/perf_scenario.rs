//! Nomad battery-mode performance gate harness opening the real desktop window through
//! `gpui_kit::open_window` so `GPUI_KIT_DRIVER="socket:..."` drives authentic Wayland/GPU frames.
//!
//! Run with:
//! `GPUI_KIT_DRIVER="socket:$probe_dir/driver.sock" CANICODE_PERF_TRACE_OUT="$evidence/nomad.ndjson" \`
//! `  cargo run --locked --release -p canicode-gpui --example perf_scenario --features perf-probe,driver-in-release`

#[cfg(not(feature = "perf-probe"))]
fn main() {
    eprintln!(
        "perf_scenario requires `--features perf-probe,driver-in-release` to record GPUI profiler metrics."
    );
    std::process::exit(2);
}

#[cfg(feature = "perf-probe")]
fn main() -> anyhow::Result<()> {
    perf_app::run()
}

#[cfg(feature = "perf-probe")]
mod perf_app {
    use std::{
        collections::{HashMap, VecDeque},
        env,
        fs::{self, File},
        os::unix::fs::DirBuilderExt,
        io::{BufWriter, Write},
        path::PathBuf,
        rc::Rc,
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, Ordering},
        },
        time::{Duration, Instant},
    };

    use anyhow::{Context as _, Result};
    use canicode_gpui::{
        client_cache::ClientCache,
        runtime::{BridgeRpcClient, BridgeTarget, load_embedded_themes, probe_bridge_server, register_embedded_fonts},
    };
    use canicode_protocol::{
        environment::ScopedThreadRef,
        primitives::{EnvironmentId, ProjectId, ThreadId, TurnItemId},
        rpc::{WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL, WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD},
    };
    use canicode_ui::{
        CanicodeWorkspaceView, DesktopWorkspaceModel, WorkspaceCallbacks,
        canicode_ext::{CanicodeExtensionBundle, i18n::Locale},
        perf_metrics::Probe,
        projection::{Limits, RowKey, shell_subscription, thread_subscription},
        timeline_projector::{Platform, Skeleton, TimelineProjector},
        timeline_view::TimelineView,
    };
    use gpui_kit::{
        self, AppContext as _, Focusable, WindowBounds, WindowOptions, bounds, div,
        profiler::{
            self,
            hang::HangDetector,
            journal::{ForegroundEvent, ForegroundJournalEntry, IntervalBoundary},
        },
        prelude::*,
        px, size,
    };
    use serde_json::{Value, json};
    use t3_client::{
        cache_store::{CacheScope, CacheStore, CacheWriteOp},
        row_models::{
            HighlightToken, SidebarRowModel, SidebarThreadStatus, TimelineBlock, TimelineRole,
            TimelineRowModel,
        },
    };

    const PROJECT_COUNT: usize = 42;
    const THREAD_COUNT: usize = 320;
    const TURN_COUNT: usize = 520;
    const ROW_COUNT: usize = TURN_COUNT * 2;
    const DIFF_FILE_COUNT: usize = 40;

    #[derive(Default)]
    struct CollectorState {
        active_combined_fg_ms: Vec<(f64, f64)>, // (elapsed_s, combined_fg_ms)
        pending_apply: VecDeque<(Instant, u64)>,
        pending_feedback: VecDeque<(&'static str, Instant, Duration)>,
        presentations: u64,
        rendered_inputs: u64,
        first_input: Option<Instant>,
        last_input: Option<Instant>,
        max_input_gap: Duration,
        thread_switches: usize,
        live_switches: usize,
        live_turns: usize,
        loaded_threads: std::collections::HashSet<ThreadId>,
        draws: usize,
        qualified: bool,
        bridge_failures: u64,
        cache_failures: u64,
        local_feedback_ms: Vec<f64>,
        bridge_rtt_ms: Vec<f64>,
        stalls_over_100ms: u64,
        journal_lost: u64,
        cache_writes: u64,
        idle_redraws: u64,
        idle_lost: u64,
        idle_wall_s: f64,
    }

    impl CollectorState {
        fn record_input(&mut self, time: Instant) {
            self.first_input.get_or_insert(time);
            if let Some(last) = self.last_input.replace(time) {
                self.max_input_gap = self.max_input_gap.max(time.saturating_duration_since(last));
            }
        }

        fn input_span(&self) -> Duration {
            self.first_input.zip(self.last_input)
                .map_or(Duration::ZERO, |(first, last)| last.saturating_duration_since(first))
        }

        fn sustained(&self) -> bool {
            self.input_span() >= Duration::from_secs(75)
                && self.max_input_gap <= Duration::from_secs(5)
                && self.thread_switches > 0
        }
    }

    fn valid_host(host: &Value) -> bool {
        host["hostname"].as_str().and_then(|h| h.split('.').next()) == Some("nomad")
            && host["desktop"] == "COSMIC"
            && host["waylandDisplay"].as_str().is_some_and(|s| !s.is_empty())
            && host["adp0Online"] == "0" && host["bat0Status"] == "Discharging"
            && host["platformProfile"] == "quiet" && host["scalingDriver"] == "amd-pstate-epp"
            && host["scalingGovernor"] == "powersave" && host["epp"] == "power"
    }

    fn valid_gpu(gpu: &Value) -> bool {
        gpu["device"].as_str().is_some_and(|s| s.contains("Radeon 780M"))
            && gpu["driver"] == "radv" && gpu["software"] == false
    }

    fn read_trimmed(path: &str) -> Option<String> {
        fs::read_to_string(path).ok().map(|s| s.trim().to_string())
    }

    fn read_proc_cpu_ticks() -> Option<u64> {
        let stat = fs::read_to_string("/proc/self/stat").ok()?;
        let after_comm = stat.rsplit_once(") ")?.1;
        let fields: Vec<&str> = after_comm.split_whitespace().collect();
        // After ") ", field index 11 is utime (field 14 overall), 12 is stime (field 15 overall).
        let utime: u64 = fields.get(11)?.parse().ok()?;
        let stime: u64 = fields.get(12)?.parse().ok()?;
        Some(utime.saturating_add(stime))
    }

    fn clock_ticks_per_sec() -> f64 {
        let ticks = nix::unistd::sysconf(nix::unistd::SysconfVar::CLK_TCK)
            .ok()
            .flatten()
            .unwrap_or(100);
        ticks.max(1) as f64
    }

    fn host_telemetry() -> Value {
        let hostname = read_trimmed("/etc/hostname")
            .or_else(|| env::var("HOSTNAME").ok())
            .unwrap_or_else(|| "unknown".to_string());
        json!({
            "hostname": hostname,
            "waylandDisplay": env::var("WAYLAND_DISPLAY").ok(),
            "desktop": env::var("XDG_CURRENT_DESKTOP").ok(),
            "vkDriverFiles": env::var("VK_DRIVER_FILES").ok(),
            "vkIcdFilenames": env::var("VK_ICD_FILENAMES").ok(),
            "wgpuAdapterName": env::var("WGPU_ADAPTER_NAME").ok(),
            "wgpuBackend": env::var("WGPU_BACKEND").ok(),
            "drmCard0": [read_trimmed("/sys/class/drm/card0/device/vendor"), read_trimmed("/sys/class/drm/card0/device/device")],
            "drmCard1": [read_trimmed("/sys/class/drm/card1/device/vendor"), read_trimmed("/sys/class/drm/card1/device/device")],
            "adp0Online": read_trimmed("/sys/class/power_supply/ADP0/online"),
            "bat0Status": read_trimmed("/sys/class/power_supply/BAT0/status"),
            "bat0Capacity": read_trimmed("/sys/class/power_supply/BAT0/capacity"),
            "platformProfile": read_trimmed("/sys/firmware/acpi/platform_profile"),
            "scalingDriver": read_trimmed("/sys/devices/system/cpu/cpu0/cpufreq/scaling_driver"),
            "scalingGovernor": read_trimmed("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor"),
            "epp": read_trimmed("/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference"),
        })
    }

    fn build_40_file_diff() -> String {
        let mut diff = String::with_capacity(24 * 1024);
        for file_idx in 0..DIFF_FILE_COUNT {
            diff.push_str(&format!(
                "diff --git a/crates/mod_{file_idx:02}/src/lib.rs b/crates/mod_{file_idx:02}/src/lib.rs\n\
                 index 1111111..2222222 100644\n\
                 --- a/crates/mod_{file_idx:02}/src/lib.rs\n\
                 +++ b/crates/mod_{file_idx:02}/src/lib.rs\n\
                 @@ -10,6 +10,9 @@ pub fn handle_batch_{file_idx:02}(items: &[u64]) -> u64 {{\n\
                 -    items.iter().sum()\n\
                 +    let mut acc = 0u64;\n\
                 +    for &v in items {{\n\
                 +        acc = acc.saturating_add(v ^ 0x{file_idx:02}u64);\n\
                 +    }}\n\
                 +    acc\n\
                  }}\n"
            ));
        }
        diff
    }

    // Each read owns its socket: dropping it cancels the subscription, including on timeout.
    async fn snapshot(target: &BridgeTarget, method: &str, input: Value) -> Result<Value> {
        tokio::time::timeout(Duration::from_secs(5), async {
            let rpc = BridgeRpcClient::connect(&target.origin, target.bearer_token.as_deref()).await?;
            let mut events = rpc.subscribe_raw(method, input)?;
            let mut event = events.recv().await.context("missing bridge snapshot")??;
            Ok(if let Some(snapshot) = event.get_mut("snapshot") {
                snapshot.take()
            } else {
                event
            })
        }).await?
    }

    async fn live_sidebar(
        target: &BridgeTarget,
        env: &EnvironmentId,
    ) -> Result<(usize, Arc<[Arc<SidebarRowModel>]>)> {
        let mut input = shell_subscription(None, None);
        input.http_snapshot_fallback = Some(false);
        let raw = snapshot(target, WS_METHOD_ORCHESTRATION_SUBSCRIBE_SHELL, json!(input)).await?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?;
        let shell = Limits::JUMP.shell(&serde_json::to_vec(&raw)?, now.as_millis() as i128)?;
        let projects = shell.projects.len();
        let rows: Arc<[_]> = shell.threads.into_iter().map(|thread| {
            Arc::new(SidebarRowModel {
                thread_ref: ScopedThreadRef {
                    environment_id: env.clone(),
                    thread_id: thread.id,
                },
                title: thread.title,
                project_label: thread.project_id.to_string(),
                branch: thread.branch.map(|branch| branch.to_string()),
                status: SidebarThreadStatus::Ready,
                unread: false,
                pinned: false,
            })
        }).collect();
        anyhow::ensure!(!rows.is_empty(), "empty shell");
        Ok((projects, rows))
    }

    async fn load_thread(target: BridgeTarget, id: ThreadId) -> Result<(usize, usize)> {
        let mut input = thread_subscription(id.clone(), None);
        input.accept_compact_ids = Some(false);
        input.accept_compact_turn_items = Some(false);
        input.accept_deduped_bodies = Some(false);
        let raw = snapshot(&target, WS_METHOD_ORCHESTRATION_SUBSCRIBE_THREAD, json!(input)).await?;
        let projection = Limits::JUMP.snapshot(&serde_json::to_vec(&raw)?)?.projection;
        anyhow::ensure!(projection.thread.id == id, "thread mismatch");
        let items = projection.visible_turn_items;
        anyhow::ensure!(!items.is_empty(), "empty projection");
        let turns = items.iter().filter(|row| row.item.kind == "user_message").count();
        Ok((items.len(), turns))
    }

    fn build_sidebar_fixture(env_id: &EnvironmentId) -> Arc<[Arc<SidebarRowModel>]> {
        let mut rows = Vec::with_capacity(THREAD_COUNT);
        for idx in 0..THREAD_COUNT {
            let proj_idx = idx % PROJECT_COUNT;
            let thread_id = ThreadId::new(format!("perf-thread-{idx:04}")).unwrap();
            rows.push(Arc::new(SidebarRowModel {
                thread_ref: ScopedThreadRef {
                    environment_id: env_id.clone(),
                    thread_id,
                },
                title: format!("P{proj_idx:02} · Thread {idx:03}: GPUI bridge & timeline check"),
                project_label: format!("project-{proj_idx:02}"),
                branch: Some(format!("feat/wave-{:02}", proj_idx % 8)),
                status: if idx % 7 == 0 {
                    SidebarThreadStatus::Working
                } else {
                    SidebarThreadStatus::Ready
                },
                unread: idx % 5 == 0,
                pinned: idx < 4,
            }));
        }
        Arc::from(rows)
    }

    fn build_timeline_fixture(
        thread_id: &ThreadId,
    ) -> (Vec<Skeleton>, Arc<HashMap<RowKey, Arc<TimelineRowModel>>>) {
        let diff_text = build_40_file_diff();
        let mut skeletons = Vec::with_capacity(ROW_COUNT);
        let mut lookup = HashMap::with_capacity(ROW_COUNT);

        for idx in 0..ROW_COUNT {
            let turn = idx / 2;
            let item_id = TurnItemId::new(format!("turn-{turn:04}-{}", idx % 2)).unwrap();
            let key = Arc::new(RowKey {
                source: thread_id.clone(),
                item: item_id,
            });
            let role = if idx % 2 == 0 {
                TimelineRole::User
            } else {
                TimelineRole::Assistant
            };

            let blocks = match turn {
                i if idx % 2 == 0 => vec![TimelineBlock::MarkdownText {
                    text: format!("{thread_id} · Turn #{i}: Inspect the workspace changes and explain the result."),
                }],
                // Place the 40-file diff near the bottom (initial viewport) and mid-timeline.
                i if i == TURN_COUNT - 3 || i == TURN_COUNT / 2 => vec![
                    TimelineBlock::MarkdownText {
                        text: format!(
                            "Turn #{i}: Full {DIFF_FILE_COUNT}-file unified diff across workspace crates."
                        ),
                    },
                    TimelineBlock::CodeBlock {
                        language: "diff".to_string(),
                        source: diff_text.clone(),
                        tokens: vec![HighlightToken {
                            kind: "diff".to_string(),
                            text: "40 files changed".to_string(),
                        }],
                    },
                ],
                i if i % 9 == 0 => vec![
                    TimelineBlock::MarkdownText {
                        text: format!("Turn #{i}: Latency distribution & KaTeX math block"),
                    },
                    TimelineBlock::MathBlock {
                        latex: r"\mathrm{p95}(F) = \inf\left\{x : \frac{1}{N}\sum_{k=1}^{N}\mathbf{1}_{f_k \le x} \ge 0.95\right\} \le 16.7\,\mathrm{ms}".to_string(),
                        display_mode: true,
                        rendered_text: "p95(F) <= 16.7 ms".to_string(),
                    },
                ],
                i if i % 11 == 0 => vec![
                    TimelineBlock::MarkdownText {
                        text: format!("Turn #{i}: Mermaid architecture diagram"),
                    },
                    TimelineBlock::DiagramBlock {
                        format: "mermaid".to_string(),
                        source: "flowchart LR\n  Bridge[Frozen P0 Bridge] --> Projection[Bounded Projection]\n  Projection --> Worker[TimelineProjector]\n  Worker --> GPUI[GPUI 16.7ms Frame]".to_string(),
                        title: format!("Pipeline {i}"),
                        nodes: vec![
                            "Bridge".into(),
                            "Projection".into(),
                            "Worker".into(),
                            "GPUI".into(),
                        ],
                        edges: vec![(0, 1, "ws".into()), (1, 2, "viewport".into()), (2, 3, "apply".into())],
                    },
                ],
                i if i % 3 == 0 => vec![
                    TimelineBlock::MarkdownText {
                        text: format!("Turn #{i}: Syntax-highlighted Rust code turn"),
                    },
                    TimelineBlock::CodeBlock {
                        language: "rust".to_string(),
                        source: format!(
                            "pub fn apply_frame_budget_{i}(updates: usize, elapsed_us: u64) -> bool {{\n\
                             \tlet within_updates = updates <= 16;\n\
                             \tlet within_time = elapsed_us < 4_000;\n\
                             \twithin_updates && within_time\n\
                             }}\n"
                        ),
                        tokens: vec![],
                    },
                ],
                i => vec![TimelineBlock::MarkdownText {
                    text: format!(
                        "Turn #{i}: Check `canicode_ext` slots, WAL cache batching, \
                         and virtualized timeline projection."
                    ),
                }],
            };

            let row = Arc::new(TimelineRowModel {
                id: format!("row-{idx:04}"),
                role,
                author_label: if idx % 2 == 0 {
                    "Operator".to_string()
                } else {
                    "Assistant".to_string()
                },
                timestamp_label: format!("12:{:02}:{:02}", (idx / 60) % 60, idx % 60),
                blocks,
            });
            lookup.insert((*key).clone(), row);
            skeletons.push(Skeleton::Row(key));
        }

        (skeletons, Arc::new(lookup))
    }

    fn percentile(sorted: &[f64], p: f64) -> f64 {
        if sorted.is_empty() {
            return 0.0;
        }
        let idx = ((p / 100.0) * (sorted.len().saturating_sub(1) as f64)).ceil() as usize;
        sorted[idx.min(sorted.len() - 1)]
    }

    // A single missed frame per flush is too sparse to move a one-second bucket's p95.
    fn count_periodic_10s_hitches(samples: &[(f64, f64)]) -> usize {
        let mut spikes: Vec<_> = samples.iter()
            .filter_map(|&(time, ms)| (ms > 16.7).then_some(time))
            .collect();
        spikes.sort_by(f64::total_cmp);
        let near = |time| {
            let index = spikes.partition_point(|&t| t < time - 0.25);
            spikes.get(index).is_some_and(|&t| t <= time + 0.25)
        };
        spikes.iter().filter(|&&t| near(t - 10.0) && near(t - 20.0)).count()
    }

    #[test]
    fn sparse_periodic_stalls_crossing_second_boundaries() {
        let mut frames: Vec<_> = (0..2_000).map(|i| (i as f64 / 60.0, 8.0)).collect();
        for i in [599, 601, 603] {
            frames[i].1 = 19.0;
        }
        assert_eq!(count_periodic_10s_hitches(&frames), 0);
        for i in [1202, 1798] {
            frames[i].1 = 19.0;
        }
        assert_eq!(count_periodic_10s_hitches(&frames), 1);
        assert_eq!(count_periodic_10s_hitches(&[(10., 16.7), (20., 16.7), (30., 16.7)]), 0);
    }

    #[test]
    fn isolated_input_and_long_gaps_are_not_sustained_activity() {
        let start = Instant::now();
        let mut state = CollectorState { thread_switches: 1, ..Default::default() };
        state.record_input(start);
        assert!(!state.sustained());
        for i in 1..=15 {
            state.record_input(start + Duration::from_secs(i * 5));
        }
        assert!(state.sustained());
        state.record_input(start + Duration::from_secs(90));
        assert!(!state.sustained());
        let mut gpu = json!({"device":"Radeon 780M","driver":"radv","software":false});
        assert!(valid_gpu(&gpu));
        gpu["software"] = json!(true);
        assert!(!valid_gpu(&gpu));
        let mut host = json!({
            "hostname": "nomad", "desktop": "COSMIC", "waylandDisplay": "wayland-1",
            "adp0Online": "0", "bat0Status": "Discharging", "platformProfile": "quiet",
            "scalingDriver": "amd-pstate-epp", "scalingGovernor": "powersave", "epp": "power"
        });
        assert!(valid_host(&host));
        host["adp0Online"] = json!("1");
        assert!(!valid_host(&host));
    }

    fn write_ndjson_line(writer: &Mutex<BufWriter<File>>, value: &Value) {
        let mut w = writer.lock().expect("trace writer poisoned");
        serde_json::to_writer(&mut *w, value).expect("write trace event");
        writeln!(&mut *w).expect("finish trace line");
    }

    pub fn run() -> Result<()> {
        let scenario_start = Instant::now();
        let probe = Probe::install().context("probe already installed")?;
        let trace_out = PathBuf::from(
            env::var_os("CANICODE_PERF_TRACE_OUT").context("set CANICODE_PERF_TRACE_OUT")?,
        );
        if let Some(parent) = trace_out.parent() {
            fs::create_dir_all(parent)?;
        }
        let trace_file = File::create_new(&trace_out)
            .with_context(|| format!("failed to create trace output {}", trace_out.display()))?;
        let trace_writer = Arc::new(Mutex::new(BufWriter::new(trace_file)));

        let server_url = env::var("CANICODE_PERF_SERVER_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:3794".to_string());
        let server_label = env::var("CANICODE_PERF_SERVER_LABEL")
            .unwrap_or_else(|_| "local-nomad".to_string());
        let server_token = env::var("CANICODE_PERF_SERVER_TOKEN").ok();
        let run_kind = env::var("CANICODE_PERF_RUN_KIND").unwrap_or_else(|_| "cold".to_string());
        let run_index: u64 = env::var("CANICODE_PERF_RUN_INDEX")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(1);
        let active_secs: u64 = env::var("CANICODE_PERF_ACTIVE_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(76);
        let idle_secs: u64 = env::var("CANICODE_PERF_IDLE_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(32);
        let cache_home = match env::var_os("CANICODE_PERF_CACHE_HOME") {
            Some(path) => PathBuf::from(path),
            None => trace_out.with_extension("cache"),
        };
        let cache_state_dir = cache_home.join("state");
        match run_kind.as_str() {
            "cold" => {
                fs::DirBuilder::new().mode(0o700).create(&cache_home)
                    .context("cold run requires a fresh cache directory")?;
                fs::DirBuilder::new().mode(0o700).create(&cache_state_dir)?;
            }
            "warm" => anyhow::ensure!(
                cache_state_dir.join("client-cache.sqlite").is_file(),
                "warm run requires the cold run's database"
            ),
            _ => anyhow::bail!("expected cold or warm run"),
        }

        let tokio_rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("perf-bridge-io")
            .build()?;

        let target = BridgeTarget {
            label: server_label.clone(),
            origin: server_url.clone(),
            bearer_token: server_token,
        };
        let initial_probe = tokio_rt.block_on(probe_bridge_server(&target));

        // Open off-thread WAL SQLite ClientCache (cold vs warm cache reuse).
        let cache = Arc::new(tokio_rt.block_on(async {
            ClientCache::open_in(cache_home, cache_state_dir).await
        })?);
        let env_id = initial_probe.server_config.as_ref()
            .map(|config| config.environment.environment_id.clone())
            .unwrap_or_else(|| EnvironmentId::new("perf-env").unwrap());
        let cached_rows = tokio_rt.block_on(cache.load_scope(&CacheScope::ComposerDrafts(env_id.clone())))?.len();
        anyhow::ensure!(
            (run_kind == "warm") == (cached_rows > 0),
            "unexpected initial cache contents: {cached_rows} rows"
        );

        let state = Arc::new(Mutex::new(CollectorState::default()));
        {
            let mut st = state.lock().unwrap();
            st.bridge_rtt_ms.push(initial_probe.rtt_ms);
        }

        let initial_bridge_ok = initial_probe.authenticated && initial_probe.server_config.is_some()
            && initial_probe.error.is_none();
        let live = if initial_bridge_ok {
            match tokio_rt.block_on(live_sidebar(&target, &env_id)) {
                Ok(shell) => Some(shell),
                Err(_) => {
                    eprintln!("Bridge shell unavailable; diagnostic render only");
                    None
                }
            }
        } else {
            None
        };
        let live_shell = live.is_some();
        let workload = if live_shell {
            "live-shell-and-thread-snapshots-with-render-fixture"
        } else {
            "synthetic-ui-with-bridge-probes"
        };
        let (projects, sidebar_rows) = live.unwrap_or_else(|| (PROJECT_COUNT, build_sidebar_fixture(&env_id)));
        let threads = sidebar_rows.len();
        let telemetry = host_telemetry();
        let mut host_ok = valid_host(&telemetry);
        write_ndjson_line(
            &trace_writer,
            &json!({
                "event": "meta",
                "t_ms": 0.0,
                "serverLabel": server_label,
                "serverUrl": server_url,
                "runKind": run_kind,
                "runIndex": run_index,
                "activeSecs": active_secs,
                "idleSecs": idle_secs,
                "projects": projects,
                "threads": threads,
                "turns": TURN_COUNT,
                "timelineRows": ROW_COUNT,
                "diffFiles": DIFF_FILE_COUNT,
                "cachedRows": cached_rows,
                "workload": workload,
                "bridgeConfig": initial_probe.server_config.is_some(),
                "bridgeReachable": initial_probe.reachable,
                "bridgeAuthenticated": initial_probe.authenticated,
                "bridgeInitialRttMs": initial_probe.rtt_ms,
                "bridgeError": initial_probe.error,
                "host": telemetry,
            }),
        );

        let project_id = ProjectId::new("project-00").unwrap();
        let thread_id = sidebar_rows[0].thread_ref.thread_id.clone();
        let (skeletons, lookup) = build_timeline_fixture(&thread_id);

        let mut model = DesktopWorkspaceModel::new(
            CanicodeExtensionBundle,
            env_id.clone(),
            project_id,
            Locale::En,
        );
        model.available_themes = load_embedded_themes();
        if let Some(first) = model.available_themes.first().cloned() {
            model.theme = first;
        }
        model.server_label = format!("{server_label} ({run_kind} #{run_index})");
        model.sidebar_rows = sidebar_rows;
        model.select_thread(env_id.clone(), thread_id.clone());
        if let Some(cfg) = &initial_probe.server_config {
            model.apply_server_config(cfg, initial_probe.commissioning.clone());
        } else if !initial_probe.environment_themes.is_empty() {
            model.apply_environment_themes(&initial_probe.environment_themes);
        }

        // Background bridge RTT probe + WAL SQLite cache write exercise strictly during active phase.
        let active_flag = Arc::new(AtomicBool::new(true));
        let stop_bg = Arc::new(tokio::sync::Notify::new());
        let (bg_done_tx, bg_done_rx) = async_channel::bounded::<()>(1);
        let bg_active = active_flag.clone();
        let bg_stop = stop_bg.clone();
        let bg_cache = cache.clone();
        let bg_state = state.clone();
        let bg_writer = trace_writer.clone();
        let bg_target = target.clone();
        let bg_env = env_id.clone();
        let bg_task = tokio_rt.spawn(async move {
            let mut seq = 0u64;
            let scope = CacheScope::ComposerDrafts(bg_env);
            let mut interval = tokio::time::interval(Duration::from_millis(2_000));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    biased;
                    _ = bg_stop.notified() => break,
                    _ = interval.tick() => {}
                }
                if !bg_active.load(Ordering::Acquire) {
                    break;
                }
                seq += 1;
                let payload = json!({
                    "seq": seq,
                    "prompt": format!("perf cache batch check {seq}"),
                });
                if let Ok(bytes) = serde_json::to_vec(&payload)
                    && bg_cache
                        .enqueue_write(CacheWriteOp::Put {
                            scope: scope.clone(),
                            key: format!("perf-draft-{}", seq % 16),
                            value: bytes,
                            updated_at_ms: seq * 2_000,
                        })
                        .await
                        .is_ok()
                {
                    bg_state.lock().unwrap().cache_writes += 1;
                } else {
                    bg_state.lock().unwrap().cache_failures += 1;
                }

                tokio::select! {
                    biased;
                    _ = bg_stop.notified() => break,
                    probe_res = probe_bridge_server(&bg_target) => {
                        let t_ms = scenario_start.elapsed().as_secs_f64() * 1_000.0;
                        let ok = probe_res.authenticated && probe_res.server_config.is_some()
                            && probe_res.error.is_none();
                        {
                            let mut state = bg_state.lock().unwrap();
                            state.bridge_rtt_ms.push(probe_res.rtt_ms);
                            state.bridge_failures += u64::from(!ok);
                        }
                        write_ndjson_line(
                            &bg_writer,
                            &json!({
                                "event": "bridge_rtt",
                                "t_ms": t_ms,
                                "rtt_ms": probe_res.rtt_ms,
                                "reachable": probe_res.reachable,
                                "authenticated": probe_res.authenticated,
                                "configOk": ok,
                            }),
                        );
                    }
                }
            }
            if bg_cache.flush().await.is_err() {
                bg_state.lock().unwrap().cache_failures += 1;
            }
            let _ = bg_done_tx.send(()).await;
        });

        let thread_io = tokio_rt.handle().clone();
        let trace_writer_app = trace_writer.clone();
        let state_app = state.clone();
        let active_flag_app = active_flag.clone();
        let stop_bg_app = stop_bg.clone();
        let server_label_app = server_label.clone();
        let server_url_app = server_url.clone();
        let run_kind_app = run_kind.clone();
        let trace_out_app = trace_out.clone();

        // Enable GPUI frame profiling BEFORE opening any window so dirty_at and DrawPhases populate.
        profiler::set_trace_enabled(true);

        gpui_kit::application()
            .with_assets(gpui_kit::assets::Assets)
            .run(move |cx| {
                gpui_kit::init(cx);
                register_embedded_fonts(cx);

                let journal = cx.foreground_journal();

                let feedback_state = state_app.clone();
                let feedback_active = active_flag_app.clone();
                #[cfg(feature = "driver-in-release")]
                let (submit, submissions) = async_channel::bounded(1);
                let mut callbacks = WorkspaceCallbacks {
                    on_local_feedback: Some(Rc::new(move |kind, elapsed| {
                        if !feedback_active.load(Ordering::Acquire) {
                            return;
                        }
                        let rendered = Instant::now();
                        let mut st = feedback_state.lock().unwrap();
                        st.rendered_inputs += 1;
                        st.record_input(rendered - elapsed);
                        st.pending_feedback.push_back((kind, rendered, elapsed));
                        #[cfg(feature = "driver-in-release")]
                        let _ = submit.try_send(());
                    })),
                    ..Default::default()
                };

                let window_options = WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(bounds(
                        gpui_kit::point(px(0.), px(0.)),
                        size(px(1440.), px(900.)),
                    ))),
                    ..Default::default()
                };

                let switch_state = state_app.clone();
                let switch_writer = trace_writer_app.clone();
                let active = active_flag_app.clone();
                let open_task = gpui_kit::open_window(window_options, cx, move |window, cx| {
                    let mut projector = TimelineProjector::new(Platform::Desktop)
                        .expect("timeline projector worker failed");
                    projector.set_source_lookup(move |key| lookup.get(key).cloned());
                    let timeline = cx.new(|cx| {
                        let mut view = TimelineView::new(
                            projector,
                            |gap, _, _| {
                                div()
                                    .id(format!("perf-gap-{}", gap.ordinal))
                                    .child(format!("Gap {}", gap.ordinal))
                                    .into_any_element()
                            },
                            window,
                            cx,
                        );
                        let end = skeletons.len();
                        view.replace(skeletons, end.saturating_sub(24)..end, cx);
                        view
                    });
                    let selected_timeline = timeline.clone();
                    let selected = Rc::new(std::cell::RefCell::new(Some(thread_id)));
                    let current = selected.clone();
                    callbacks.on_select_thread = Some(Rc::new(move |key, _, cx| {
                        let next = &key.0.thread_id;
                        if current.borrow().as_ref() == Some(next) {
                            return;
                        }
                        let (rows, data) = build_timeline_fixture(next);
                        let end = rows.len();
                        selected_timeline.update(cx, |view, cx| {
                            view.projector().set_source_lookup(move |key| data.get(key).cloned());
                            view.replace(rows, end.saturating_sub(24)..end, cx);
                        });
                        current.replace(Some(next.clone()));
                        let switch = {
                            let mut state = switch_state.lock().unwrap();
                            state.thread_switches += 1;
                            state.thread_switches
                        };
                        write_ndjson_line(&switch_writer, &json!({
                            "event": "thread_switch", "switch": switch, "rows": end,
                            "t_ms": scenario_start.elapsed().as_secs_f64() * 1_000.0,
                        }));
                        if live_shell {
                            let read = thread_io.spawn(load_thread(target.clone(), next.clone()));
                            let writer = switch_writer.clone();
                            let state = switch_state.clone();
                            let selection = current.clone();
                            let requested = next.clone();
                            let active = active.clone();
                            cx.spawn(async move |_| {
                                let Ok(Ok((items, turns))) = read.await else { return };
                                if !active.load(Ordering::Acquire) || selection.borrow().as_ref() != Some(&requested) {
                                    return;
                                }
                                let mut state = state.lock().unwrap();
                                if state.thread_switches != switch {
                                    return;
                                }
                                state.live_switches += 1;
                                let fresh = state.loaded_threads.insert(requested);
                                if fresh {
                                    state.live_turns += turns;
                                }
                                write_ndjson_line(&writer, &json!({
                                    "event": "thread_snapshot", "switch": switch,
                                    "items": items, "turns": turns, "fresh": fresh,
                                    "t_ms": scenario_start.elapsed().as_secs_f64() * 1_000.0,
                                }));
                            }).detach();
                        }
                    }));
                    let new_timeline = timeline.clone();
                    callbacks.on_new_local_thread = Some(Rc::new(move |_, cx| {
                        selected.take();
                        new_timeline.update(cx, |view, cx| view.replace(Vec::new(), 0..0, cx));
                    }));
                    let workspace =
                        cx.new(|cx| CanicodeWorkspaceView::new(model, timeline, callbacks, cx));
                    let focus = workspace.read(cx).focus_handle(cx);
                    window.focus(&focus, cx);
                    window.activate_window();
                    workspace
                });

                let state_life = state_app.clone();
                let writer_life = trace_writer_app.clone();
                let mut probe_life = probe;
                let active_life = active_flag_app.clone();
                let stop_bg_life = stop_bg_app.clone();

                cx.spawn(async move |cx| {
                    let Ok((window, workspace_entity)) = open_task.await else {
                        eprintln!("GPUI window could not open");
                        let _ = cx.update(|cx| cx.quit());
                        return;
                    };
                    let window_open_ms = scenario_start.elapsed().as_secs_f64() * 1_000.0;
                    let gpu = window.update(cx, |_, window, _| {
                        window.gpu_specs().map(|spec| json!({
                            "device": spec.device_name, "driver": spec.driver_name,
                            "software": spec.is_software_emulated,
                        }))
                    }).ok().flatten();
                    let gpu_ok = gpu.as_ref().is_some_and(valid_gpu);
                    // The socket driver draws without submitting. After it yields, submit
                    // its latest scene through GPUI, not a second synthetic draw.
                    #[cfg(feature = "driver-in-release")]
                    cx.spawn(async move |cx| {
                        while submissions.recv().await.is_ok() {
                            if window.update(cx, |_, w, _| w.present_if_needed()).is_err() {
                                break;
                            }
                        }
                    })
                    .detach();
                    write_ndjson_line(
                        &writer_life,
                        &json!({
                            "event": "window_open",
                            "t_ms": scenario_start.elapsed().as_secs_f64() * 1_000.0,
                            "windowOpenMs": window_open_ms,
                            "gpu": gpu,
                        }),
                    );
                    // Start active-session collector and HangDetector after one-time GPU/Wayland surface open.
                    let mut collector = journal.collector();
                    let mut hang_detector = HangDetector::new(
                        journal.clone(),
                        Duration::from_millis(100),
                        Duration::from_nanos(16_666_667),
                    );

                    // Active phase: drain ForegroundJournal + HangDetector + Probe off-hot-path
                    // every 500 ms so ring buffers never overflow, without invalidating the window.
                    let active_start = Instant::now();
                    let active_deadline = active_start + Duration::from_secs(active_secs);
                    while Instant::now() < active_deadline {
                        cx.background_executor()
                            .timer(Duration::from_millis(500))
                            .await;
                        host_ok &= cx.background_executor().spawn(async {
                            valid_host(&host_telemetry())
                        }).await;
                        drain_active_samples(
                            &mut collector,
                            &mut hang_detector,
                            &mut probe_life,
                            &state_life,
                            &writer_life,
                            scenario_start,
                        );
                    }

                    // Transition to settled idle window: stop background work & flush cache completely.
                    active_life.store(false, Ordering::Release);
                    let active_wall_s = active_start.elapsed().as_secs_f64();
                    stop_bg_life.notify_one();
                    let _ = workspace_entity.update(cx, |view, cx| {
                        view.timeline().update(cx, |tl, cx| tl.set_running(None, cx));
                    });
                    let flushed = bg_done_rx.recv().await.is_ok();
                    // Give any in-flight compositor frame 1.5s to settle completely before idle starts.
                    cx.background_executor()
                        .timer(Duration::from_millis(1_500))
                        .await;
                    // Projector completions can draw after the driver's last input.
                    #[cfg(feature = "driver-in-release")]
                    let _ = window.update(cx, |_, w, _| w.present_if_needed());
                    drain_active_samples(
                        &mut collector,
                        &mut hang_detector,
                        &mut probe_life,
                        &state_life,
                        &writer_life,
                        scenario_start,
                    );

                    // Mark exact idle boundary: ZERO timers, ZERO wakes, ZERO redraws for `idle_secs`.
                    let idle_start = Instant::now();
                    let cpu_ticks_start = read_proc_cpu_ticks();
                    write_ndjson_line(
                        &writer_life,
                        &json!({
                            "event": "phase_idle_start",
                            "t_ms": scenario_start.elapsed().as_secs_f64() * 1_000.0,
                            "idleTargetSecs": idle_secs,
                        }),
                    );

                    cx.background_executor()
                        .timer(Duration::from_secs(idle_secs))
                        .await;

                    let idle_wall_s = idle_start.elapsed().as_secs_f64();
                    let final_host = host_telemetry();
                    let idle_cpu_pct = cpu_ticks_start.zip(read_proc_cpu_ticks())
                        .and_then(|(start, end)| end.checked_sub(start))
                        .map(|ticks| ticks as f64 * 100.0 / clock_ticks_per_sec() / idle_wall_s);
                    host_ok &= valid_host(&final_host);

                    let idle_drained = collector.collect_unseen();
                    let mut idle_draws = std::collections::HashSet::new();
                    for entry in &idle_drained.entries {
                        if let ForegroundJournalEntry::Event(ForegroundEvent::Present(p)) = entry {
                            idle_draws.insert(p.present_start);
                        }
                        match entry {
                            ForegroundJournalEntry::Event(ForegroundEvent::Draw(frame)) => {
                                idle_draws.insert(frame.draw_start);
                            }
                            ForegroundJournalEntry::Boundary(IntervalBoundary::Presented(p)) => {
                                idle_draws.remove(&p.presentation.present_start);
                                idle_draws.insert(p.frame.draw_start);
                            }
                            _ => {}
                        }
                    }
                    let idle_redraws = idle_draws.len() as u64;

                    write_ndjson_line(
                        &writer_life,
                        &json!({
                            "event": "phase_idle_end",
                            "t_ms": scenario_start.elapsed().as_secs_f64() * 1_000.0,
                            "idleWallSecs": idle_wall_s,
                            "idleRedraws": idle_redraws,
                            "idleCpuPctOfOneCore": idle_cpu_pct,
                            "idleJournalLost": idle_drained.lost,
                        }),
                    );

                    let summary_json = {
                        let mut st = state_life.lock().unwrap();
                        st.idle_redraws = idle_redraws;
                        st.idle_lost = idle_drained.lost;
                        st.idle_wall_s = idle_wall_s;

                        let mut fg_vals: Vec<f64> =
                            st.active_combined_fg_ms.iter().map(|(_, ms)| *ms).collect();
                        fg_vals.sort_by(|a, b| a.total_cmp(b));

                        let mut fb_vals = std::mem::take(&mut st.local_feedback_ms);
                        fb_vals.sort_by(|a, b| a.total_cmp(b));

                        let mut rtt_vals = std::mem::take(&mut st.bridge_rtt_ms);
                        rtt_vals.sort_by(|a, b| a.total_cmp(b));

                        let fg_p50 = percentile(&fg_vals, 50.0);
                        let periodic_10s_hitches =
                            count_periodic_10s_hitches(&st.active_combined_fg_ms);
                        let fg_p95 = percentile(&fg_vals, 95.0);
                        let fg_p99 = percentile(&fg_vals, 99.0);
                        let fg_max = fg_vals.last().copied().unwrap_or(0.0);

                        let fb_p50 = percentile(&fb_vals, 50.0);
                        let fb_p95 = percentile(&fb_vals, 95.0);
                        let fb_p99 = percentile(&fb_vals, 99.0);
                        let fb_max = fb_vals.last().copied().unwrap_or(0.0);

                        let diagnostics_met = active_wall_s >= 75.0 && idle_wall_s >= 30.0
                            && host_ok && gpu_ok && st.sustained()
                            && st.presentations as usize == fg_vals.len()
                            && st.rendered_inputs as usize == fb_vals.len()
                            && initial_bridge_ok && st.bridge_failures == 0 && rtt_vals.len() > 1
                            && flushed && st.cache_failures == 0 && st.cache_writes > 0
                            && st.journal_lost == 0 && st.idle_lost == 0 && probe_life.dropped() == 0
                            && st.pending_feedback.is_empty() && st.pending_apply.is_empty()
                            && !fg_vals.is_empty()
                            && !fb_vals.is_empty()
                            && fg_p95 <= 16.7
                            && fb_p95 < 50.0
                            && st.stalls_over_100ms == 0
                            && periodic_10s_hitches == 0
                            && st.idle_redraws == 0
                            && idle_cpu_pct.is_some_and(|cpu| cpu < 1.0);
                        st.qualified = diagnostics_met && live_shell && projects >= 40 && threads >= 300
                            && st.live_switches == st.thread_switches && st.loaded_threads.len() >= 2
                            && st.live_turns >= 500;

                        json!({
                            "event": "summary",
                            "serverLabel": server_label_app,
                            "serverUrl": server_url_app,
                            "runKind": run_kind_app,
                            "runIndex": run_index,
                            "traceOut": trace_out_app.display().to_string(),
                            "frameCount": fg_vals.len(),
                            "workload": workload,
                            "liveSwitches": st.live_switches, "liveTurns": st.live_turns,
                            "diagnosticsMet": diagnostics_met,
                            "hostOk": host_ok, "gpuOk": gpu_ok,
                            "inputSpanSecs": st.input_span().as_secs_f64(),
                            "maxInputGapSecs": st.max_input_gap.as_secs_f64(),
                            "threadSwitches": st.thread_switches, "drawCount": st.draws,
                            "combinedFgMs": {
                                "p50": fg_p50,
                                "p95": fg_p95,
                                "p99": fg_p99,
                                "max": fg_max,
                            },
                            "localFeedbackCount": fb_vals.len(),
                            "localFeedbackMs": (!fb_vals.is_empty()).then(|| json!({
                                "p50": fb_p50,
                                "p95": fb_p95,
                                "p99": fb_p99,
                                "max": fb_max,
                            })),
                            "bridgeRttMs": {
                                "count": rtt_vals.len(),
                                "p50": percentile(&rtt_vals, 50.0),
                                "p95": percentile(&rtt_vals, 95.0),
                                "max": rtt_vals.last().copied().unwrap_or(0.0),
                            },
                            "activeWallSecs": active_wall_s,
                            "presentations": st.presentations,
                            "renderedInputs": st.rendered_inputs,
                            "unpresentedInputs": st.pending_feedback.len(),
                            "unmatchedApply": st.pending_apply.len(),
                            "probeDropped": probe_life.dropped(),
                            "bridgeFailures": st.bridge_failures,
                            "cacheFailures": st.cache_failures,
                            "flushComplete": flushed,
                            "cacheWrites": st.cache_writes,
                            "stallsOver100ms": st.stalls_over_100ms,
                            "periodic10sHitches": periodic_10s_hitches,
                            "idleWallSecs": st.idle_wall_s,
                            "idleRedraws": st.idle_redraws,
                            "idleCpuPctOfOneCore": idle_cpu_pct,
                            "journalLost": st.journal_lost + st.idle_lost,
                            "pass": st.qualified,
                        })
                    };

                    write_ndjson_line(&writer_life, &summary_json);
                    {
                        let mut w = writer_life.lock().unwrap();
                        w.flush().expect("flush qualification trace");
                        w.get_ref().sync_all().expect("sync qualification trace");
                    }
                    println!("{summary_json}");
                    let _ = cx.update(|cx| cx.quit());
                })
                .detach();
            });

        active_flag.store(false, Ordering::Release);
        stop_bg.notify_one();
        tokio_rt.block_on(async {
            tokio::time::timeout(Duration::from_secs(5), bg_task).await??;
            cache.close().await?;
            Ok::<_, anyhow::Error>(())
        })?;
        anyhow::ensure!(state.lock().unwrap().qualified, "Nomad gate not qualified; see trace summary");
        Ok(())
    }

    fn drain_active_samples(
        collector: &mut gpui_kit::profiler::journal::ForegroundJournalCollector,
        hang_detector: &mut HangDetector,
        probe: &mut Probe,
        state: &Arc<Mutex<CollectorState>>,
        writer: &Arc<Mutex<BufWriter<File>>>,
        scenario_start: Instant,
    ) {
        // Drain canicode-ui Probe NDJSON events first to capture `frame_ns` (apply_frame duration).
        let mut probe_buf = Vec::new();
        probe.drain(&mut probe_buf).expect("drain UI probe");
        if !probe_buf.is_empty() {
            for line in String::from_utf8_lossy(&probe_buf).lines() {
                if let Ok(val) = serde_json::from_str::<Value>(line) {
                    if val["event"].as_str() == Some("frame_ns")
                        && let (Some(ns), Some(t_ns)) = (val["value"].as_u64(), val["t_ns"].as_u64())
                    {
                        state.lock().unwrap().pending_apply
                            .push_back((scenario_start + Duration::from_nanos(t_ns), ns));
                    }
                    write_ndjson_line(
                        writer,
                        &json!({
                            "event": "ui_probe",
                            "payload": val,
                        }),
                    );
                }
            }
        }

        let drained = collector.collect_unseen();
        let mut st = state.lock().unwrap();
        st.journal_lost += drained.lost;

        for entry in drained.entries {
            let frame_timing = match entry {
                ForegroundJournalEntry::Event(ForegroundEvent::Draw(frame)) => {
                    st.draws += 1;
                    let duration_ms = frame.draw_duration().as_secs_f64() * 1_000.0;
                    if duration_ms > 100.0 {
                        st.stalls_over_100ms += 1;
                    }
                    write_ndjson_line(writer, &json!({
                        "event": "draw", "draw_ms": duration_ms,
                        "t_ms": frame.draw_start.duration_since(scenario_start).as_secs_f64() * 1_000.0,
                    }));
                    continue;
                }
                ForegroundJournalEntry::Event(ForegroundEvent::Present(p)) => {
                    write_ndjson_line(writer, &json!({
                        "event": "platform_submit",
                        "t_ms": p.present_end.duration_since(scenario_start).as_secs_f64() * 1_000.0,
                    }));
                    continue;
                }
                ForegroundJournalEntry::Boundary(IntervalBoundary::Presented(p)) => {
                    st.presentations += 1;
                    let draw_end = p.frame.draw_start + p.frame.draw_duration();
                    let presented = p.presentation.present_end;
                    let t_ms = presented.duration_since(scenario_start).as_secs_f64() * 1_000.0;
                    write_ndjson_line(writer, &json!({
                        "event": "present", "t_ms": t_ms,
                        "drawStartMs": p.frame.draw_start.duration_since(scenario_start).as_secs_f64() * 1_000.0,
                        "present_ms": p.presentation.present_duration().as_secs_f64() * 1_000.0,
                    }));
                    // A driver draw may never be presented. Only a presentation of that
                    // render or a later frame can complete an input sample.
                    while let Some(&(kind, rendered, elapsed)) = st.pending_feedback.front() {
                        if rendered > draw_end {
                            break;
                        }
                        st.pending_feedback.pop_front();
                        let ms = (presented.duration_since(rendered) + elapsed).as_secs_f64() * 1_000.0;
                        st.local_feedback_ms.push(ms);
                        write_ndjson_line(writer, &json!({
                            "event": "local_feedback", "kind": kind, "ms": ms, "t_ms": t_ms,
                            "input_to_render_ms": elapsed.as_secs_f64() * 1_000.0,
                            "render_ms": rendered.duration_since(scenario_start).as_secs_f64() * 1_000.0,
                        }));
                    }
                    p.frame
                }
                ForegroundJournalEntry::Event(ev) => {
                    let dur_ms = ev.duration().as_secs_f64() * 1_000.0;
                    if dur_ms >= 5.0 {
                        write_ndjson_line(
                            writer,
                            &json!({
                                "event": "fg_event",
                                "t_ms": scenario_start.elapsed().as_secs_f64() * 1_000.0,
                                "duration_ms": dur_ms,
                                "detail": format!("{ev:?}"),
                            }),
                        );
                    }
                    continue;
                }
                _ => continue,
            };

            let mut apply_ns = 0;
            while let Some(&(completed, ns)) = st.pending_apply.front() {
                if completed > frame_timing.draw_start {
                    break;
                }
                st.pending_apply.pop_front();
                apply_ns += ns;
            }

            let draw_ms = frame_timing.draw_duration().as_secs_f64() * 1_000.0;
            let apply_ms = apply_ns as f64 / 1_000_000.0;
            let combined_fg_ms = draw_ms + apply_ms;
            let t_s = frame_timing.draw_start.duration_since(scenario_start).as_secs_f64();
            st.active_combined_fg_ms.push((t_s, combined_fg_ms));
            if draw_ms <= 100.0 && combined_fg_ms > 100.0 {
                st.stalls_over_100ms += 1;
            }
            write_ndjson_line(
                writer,
                &json!({
                    "event": "frame",
                    "t_ms": t_s * 1_000.0,
                    "draw_ms": draw_ms,
                    "request_layout_ms": frame_timing.phases.request_layout.as_secs_f64() * 1_000.0,
                    "prepaint_ms": frame_timing.phases.prepaint.as_secs_f64() * 1_000.0,
                    "paint_ms": frame_timing.phases.paint.as_secs_f64() * 1_000.0,
                    "apply_frame_ms": apply_ms,
                    "combined_fg_ms": combined_fg_ms,
                }),
            );
        }

        for incident in hang_detector.poll() {
            let duration = incident.contributors.first().map(|c| c.duration()).unwrap_or_default();
            let duration_ms = duration.as_secs_f64() * 1_000.0;
            if duration_ms > 100.0 {
                st.stalls_over_100ms += 1;
            }
            write_ndjson_line(
                writer,
                &json!({
                    "event": "stall",
                    "t_ms": scenario_start.elapsed().as_secs_f64() * 1_000.0,
                    "trigger": incident.trigger.as_str(),
                    "duration_ms": duration_ms,
                }),
            );
        }
    }
}
