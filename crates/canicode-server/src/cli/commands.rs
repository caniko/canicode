//! Complete `clap` CLI command matrix mirroring `bin.ts`, `binMain.ts`, `binCli.ts`,
//! and `docs/migration/p1-contract-inventory.json`, plus P4D Rust commands (`audit-db`,
//! `fleetix via`, `run watch`, `__preview-supervisor`).

use std::path::PathBuf;

use clap::{Args, Parser, Subcommand};

#[derive(Parser, Debug, Clone)]
#[command(
    name = "canicode",
    aliases = ["c2"],
    version = super::VERSION,
    about = "Open Canicode in your browser. To use it from your other devices, run `canicode up`.",
    disable_help_subcommand = true
)]
pub struct CanicodeCli {
    #[command(flatten)]
    pub server: SharedServerFlags,

    #[command(subcommand)]
    pub command: Option<CanicodeCommand>,
}

#[derive(Args, Debug, Clone, Default)]
pub struct SharedServerFlags {
    #[arg(long, env = "T3CODE_PORT", global = true)]
    pub port: Option<u16>,

    #[arg(long, env = "T3CODE_HOST", global = true)]
    pub host: Option<String>,

    #[arg(long, env = "CANICODE_HOME", alias = "home", global = true)]
    pub base_dir: Option<PathBuf>,

    #[arg(long, env = "T3CODE_MODE", global = true)]
    pub mode: Option<String>,

    #[arg(long, global = true)]
    pub dev_url: Option<String>,

    #[arg(long, global = true)]
    pub no_browser: bool,

    #[arg(long, global = true)]
    pub json: bool,

    #[arg(long, global = true)]
    pub wg: Option<String>,
}

#[derive(Subcommand, Debug, Clone)]
pub enum CanicodeCommand {
    /// Show command help.
    Help,

    /// Run the Canicode HTTP/WebSocket server in the foreground.
    Serve(SharedServerFlags),

    /// Hidden alias for `serve`.
    #[command(hide = true)]
    Start(SharedServerFlags),

    /// Manage authentication pairing links, sessions, and connected devices.
    Auth(AuthCommand),

    /// Mint or inspect a pairing URL / code for connecting another device.
    Pair(PairArgs),

    /// Desktop enrollment and peer management (`c2-enroll` compatible).
    Desktop(DesktopCommand),

    /// Manage registered workspace projects.
    Project(ProjectCommand),

    /// Inspect or validate runtime policy configuration.
    Policy(PolicyCommand),

    /// Create, resolve, inspect, list, or cancel operator requests.
    #[command(name = "operator-request")]
    OperatorRequest(OperatorRequestCommand),

    /// List, start, send, stop, show, tag, or move agent threads.
    Thread(ThreadCommand),

    /// Manage terminal/UI theme settings.
    Theme(ThemeCommand),

    /// Manage local TLS certificates.
    Tls(TlsCommand),

    /// Manage linked Canicode environments.
    Environment(EnvironmentCommand),

    /// Focus or control a running Canicode desktop app instance over local IPC.
    App(AppArgs),

    /// Run environment, database, browser, and runtime health diagnostics.
    Doctor(DoctorArgs),

    /// Manage the Canicode background user service.
    Service(ServiceCommand),

    /// Migrate a legacy Canicode/T3 home directory cleanly (rejecting rogue symlinks).
    #[command(name = "migrate-home")]
    MigrateHome(MigrateHomeArgs),

    /// Update Canicode runtime binaries.
    Update(UpdateArgs),

    /// Install the Canicode CLI shim onto PATH.
    Install(InstallArgs),

    /// Uninstall the Canicode CLI shim.
    Uninstall(UninstallArgs),

    /// Inspect or summarize trace captures.
    Trace(TraceCommand),

    /// Set up or diagnose the headless preview browser host environment.
    Browser(BrowserCommand),

    /// Start, inspect, signal, and manage Canicode workflows.
    Workflow(WorkflowCommand),

    /// Print Canicode server and tunnel status.
    Status(StatusArgs),

    /// Start Canicode for remote access across devices.
    Up(UpArgs),

    /// Connect to or manage T3 Connect relay state.
    Connect(ConnectCommand),

    /// List or inspect user feedback entries.
    Feedback(FeedbackCommand),

    /// Read-only audit of a Canicode SQLite database (`statev2.sqlite`).
    #[command(name = "audit-db")]
    AuditDb(AuditDbArgs),

    /// Fleetix compute placement & `herdr.dev` (`hc machine add --via`) transport wrapper.
    Fleetix(FleetixCommand),

    /// Validate a local plan or manage prepared plans (CANICODE_PROJECT_ID).
    Plan(PlanCommand),

    /// Control execution runs on CANICODE_SERVER_URL for CANICODE_PROJECT_ID.
    Run(RunCommand),

    // ---------------- Hidden fast paths & internal helpers ----------------

    /// Hidden preview browser containment supervisor.
    #[command(name = "__preview-supervisor", hide = true)]
    PreviewSupervisor {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Hidden service launcher supervisor.
    #[command(name = "__service-launcher", hide = true)]
    ServiceLauncher {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Hidden child process proxy launcher.
    #[command(name = "__process-launcher", hide = true)]
    ProcessLauncher {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Hidden ACP MCP stdio bridge helper.
    #[command(name = "acp-mcp-bridge", hide = true)]
    AcpMcpBridge {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Hidden ACP MCP one-shot call helper.
    #[command(name = "acp-mcp-call", hide = true)]
    AcpMcpCall {
        tool: Option<String>,
        payload: Option<String>,
    },

    /// Hidden document text extraction worker.
    #[command(name = "__document-text", hide = true)]
    DocumentText {
        path: Option<PathBuf>,
        mime_type: Option<String>,
    },

    /// Hidden managed ChatGPT token helper.
    #[command(name = "__managed-chatgpt-token", hide = true)]
    ManagedChatGptToken {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Hidden native speech worker.
    #[command(name = "__speech-worker", hide = true)]
    SpeechWorker {
        mode: Option<String>,
        model: Option<String>,
    },

    /// Hidden Claude history migration helper.
    #[command(name = "__claude-history", hide = true)]
    ClaudeHistory {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },

    /// Hidden staged-runtime service preflight check (returns exit 78 on schema block).
    #[command(name = "__service-preflight", hide = true)]
    ServicePreflight(ServicePreflightArgs),

    /// Hidden SSH port/readiness helper suite.
    #[command(name = "__ssh-helper", hide = true)]
    SshHelper(SshHelperCommand),
}

// ---------------- Auth ----------------

#[derive(Args, Debug, Clone)]
pub struct AuthCommand {
    #[command(subcommand)]
    pub action: AuthSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum AuthSubcommand {
    Pairing(AuthPairingCommand),
    Session(AuthSessionCommand),
    #[command(name = "connect-device")]
    ConnectDevice(AuthConnectDeviceCommand),
}

#[derive(Args, Debug, Clone)]
pub struct AuthPairingCommand {
    #[command(subcommand)]
    pub action: AuthPairingAction,
}

#[derive(Subcommand, Debug, Clone)]
pub enum AuthPairingAction {
    Create {
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        role: Option<String>,
        #[arg(long)]
        ttl_secs: Option<u64>,
    },
    List,
    Revoke {
        id: String,
    },
}

#[derive(Args, Debug, Clone)]
pub struct AuthSessionCommand {
    #[command(subcommand)]
    pub action: AuthSessionAction,
}

#[derive(Subcommand, Debug, Clone)]
pub enum AuthSessionAction {
    Issue {
        #[arg(long)]
        subject: Option<String>,
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        ttl_secs: Option<u64>,
    },
    List,
    Revoke {
        session_id: String,
    },
}

#[derive(Args, Debug, Clone)]
pub struct AuthConnectDeviceCommand {
    #[command(subcommand)]
    pub action: AuthConnectDeviceAction,
}

#[derive(Subcommand, Debug, Clone)]
pub enum AuthConnectDeviceAction {
    List,
    Approve { id: String },
    Revoke { id: String },
}

// ---------------- Pair / Desktop ----------------

#[derive(Args, Debug, Clone)]
pub struct PairArgs {
    #[arg(long)]
    pub label: Option<String>,
    #[arg(long)]
    pub token_only: bool,
    #[arg(long)]
    pub ttl_secs: Option<u64>,
}

#[derive(Args, Debug, Clone)]
pub struct DesktopCommand {
    #[command(subcommand)]
    pub action: DesktopSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum DesktopSubcommand {
    /// Enroll or renew desktop peers from a JSON configuration (`c2-enroll` compatible).
    Connect {
        #[arg(long)]
        config: PathBuf,
    },
}

// ---------------- Project / Policy / Operator Request ----------------

#[derive(Args, Debug, Clone)]
pub struct ProjectCommand {
    #[command(subcommand)]
    pub action: ProjectSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum ProjectSubcommand {
    Add { path: PathBuf, #[arg(long)] title: Option<String> },
    Remove { id: String },
    Rename { id: String, title: String },
    Import { path: PathBuf },
    Sync,
}

#[derive(Args, Debug, Clone)]
pub struct PolicyCommand {
    #[command(subcommand)]
    pub action: PolicySubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum PolicySubcommand {
    Show,
    Check {
        #[arg(long)]
        file: Option<PathBuf>,
    },
    Settings,
    Templates,
}

#[derive(Args, Debug, Clone)]
pub struct OperatorRequestCommand {
    #[command(subcommand)]
    pub action: OperatorRequestSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum OperatorRequestSubcommand {
    Create {
        #[arg(long = "input")]
        input: Option<String>,
    },
    Resolve {
        #[arg(long = "input")]
        input: Option<String>,
    },
    Status { request_id: String },
    List,
    Cancel { request_id: String },
}

// ---------------- Thread / Theme / TLS / Environment ----------------

#[derive(Args, Debug, Clone)]
pub struct ThreadCommand {
    #[command(subcommand)]
    pub action: ThreadSubcommand,
}

#[derive(Args, Debug, Clone)]
pub struct ThreadStartArgs {
    /// Project id or a path inside the project.
    #[arg(
        required_unless_present = "project_flag",
        conflicts_with = "project_flag"
    )]
    pub project: Option<String>,
    /// Message for the agent, or - to read it from stdin.
    #[arg(required_unless_present = "prompt", conflicts_with = "prompt")]
    pub message: Option<String>,
    #[arg(long = "project", requires = "prompt")]
    pub project_flag: Option<String>,
    #[arg(long, requires = "project_flag")]
    pub prompt: Option<String>,
    /// Signed Paperclip launch admission or a file containing it.
    #[arg(long, value_name = "TOKEN_OR_PATH")]
    pub admission: Option<String>,
    #[arg(long)]
    pub title: Option<String>,
    #[arg(long, requires = "model")]
    pub provider: Option<String>,
    #[arg(long, requires = "provider")]
    pub model: Option<String>,
    #[arg(long, requires = "provider", value_name = "ID=VALUE")]
    pub option: Vec<String>,
    /// Wait for the run and print its reply.
    #[arg(long)]
    pub wait: bool,
}

#[derive(Subcommand, Debug, Clone)]
pub enum ThreadSubcommand {
    List,
    Start(ThreadStartArgs),
    Send {
        thread_id: String,
        message: Option<String>,
    },
    Stop { thread_id: String },
    Show { thread_id: String },
    Tag { thread_id: String, tag: String },
    Move {
        thread_id: String,
        target: Option<String>,
        #[arg(long)]
        no_project: bool,
    },
}

#[derive(Args, Debug, Clone)]
pub struct ThemeCommand {
    #[command(subcommand)]
    pub action: ThemeSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum ThemeSubcommand {
    Set { name: String },
    Clear,
    Show,
}

#[derive(Args, Debug, Clone)]
pub struct TlsCommand {
    #[command(subcommand)]
    pub action: TlsSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum TlsSubcommand {
    Init {
        #[arg(long)]
        host: Vec<String>,
    },
}

#[derive(Args, Debug, Clone)]
pub struct EnvironmentCommand {
    #[command(subcommand)]
    pub action: EnvironmentSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum EnvironmentSubcommand {
    Link { url: String, #[arg(long)] label: Option<String> },
    List,
    Unlink { id: String },
}

// ---------------- App / Doctor / Service / Lifecycle ----------------

#[derive(Args, Debug, Clone)]
pub struct AppArgs {
    #[arg(long)]
    pub ipc_dir: Option<PathBuf>,
    #[arg(long)]
    pub focus: bool,
}

#[derive(Args, Debug, Clone)]
pub struct DoctorArgs {
    #[arg(long)]
    pub database_path: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
pub struct ServiceCommand {
    #[command(subcommand)]
    pub action: ServiceSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum ServiceSubcommand {
    Install,
    Restart,
    Uninstall,
    Status,
    Protect,
    #[command(hide = true)]
    Update,
}

#[derive(Args, Debug, Clone)]
pub struct MigrateHomeArgs {
    #[arg(long)]
    pub from: PathBuf,
    #[arg(long)]
    pub to: Option<PathBuf>,
    #[arg(long)]
    pub dry_run: bool,
}

#[derive(Args, Debug, Clone)]
pub struct UpdateArgs {
    #[arg(long)]
    pub check: bool,
    #[arg(long)]
    pub version: Option<String>,
}

#[derive(Args, Debug, Clone)]
pub struct InstallArgs {
    #[arg(short = 'y', long)]
    pub yes: bool,
    #[arg(long)]
    pub bin_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
pub struct UninstallArgs {
    #[arg(short = 'y', long)]
    pub yes: bool,
    #[arg(long)]
    pub bin_dir: Option<PathBuf>,
}

// ---------------- Trace / Browser / Workflow / Status / Up / Connect / Feedback ----------------

#[derive(Args, Debug, Clone)]
pub struct TraceCommand {
    #[command(subcommand)]
    pub action: TraceSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum TraceSubcommand {
    Summary { path: PathBuf },
}

#[derive(Args, Debug, Clone)]
pub struct BrowserCommand {
    #[command(subcommand)]
    pub action: BrowserSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum BrowserSubcommand {
    Setup {
        #[arg(long)]
        check: bool,
    },
}

#[derive(Args, Debug, Clone)]
pub struct WorkflowCommand {
    #[command(subcommand)]
    pub action: WorkflowSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum WorkflowSubcommand {
    Start { workflow: String },
    List,
    Show { run_id: String },
    Resume { run_id: String },
    Cancel { run_id: String },
    Signal { run_id: String, name: String },
    Withdraw { run_id: String },
    Questions { run_id: Option<String> },
    Hooks,
    Store(WorkflowStoreCommand),
}

#[derive(Args, Debug, Clone)]
pub struct WorkflowStoreCommand {
    #[command(subcommand)]
    pub action: WorkflowStoreSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum WorkflowStoreSubcommand {
    List,
    Set { key: String, value: String },
    Delete { key: String },
}

#[derive(Args, Debug, Clone)]
pub struct StatusArgs {
    #[arg(long)]
    pub verbose: bool,
}

#[derive(Args, Debug, Clone)]
pub struct UpArgs {
    #[arg(long)]
    pub share: bool,
}

#[derive(Args, Debug, Clone)]
pub struct ConnectCommand {
    #[command(subcommand)]
    pub action: ConnectSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum ConnectSubcommand {
    Login,
    Link,
    Status,
    Publish,
    Unlink,
    Logout,
}

#[derive(Args, Debug, Clone)]
pub struct FeedbackCommand {
    #[command(subcommand)]
    pub action: FeedbackSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum FeedbackSubcommand {
    List,
}

// ---------------- P4D Rust-native additions ----------------

#[derive(Args, Debug, Clone)]
pub struct AuditDbArgs {
    /// Path to `statev2.sqlite` (defaults to `<base-dir>/userdata/statev2.sqlite`).
    pub path: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
pub struct FleetixCommand {
    #[command(subcommand)]
    pub action: FleetixSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum FleetixSubcommand {
    /// Transport wrapper for `hc machine add --via "canicode fleetix via <target>"`.
    Via {
        target: String,
        #[arg(long)]
        dry_run: bool,
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        remote_args: Vec<String>,
    },
    /// Show Fleetix compute configuration resolved from environment.
    Status,
}

#[derive(Args, Debug, Clone)]
pub struct PlanCommand {
    #[command(subcommand)]
    pub action: PlanSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum PlanSubcommand {
    /// Check Markdown structure and dependencies offline. Preparation checks server bindings.
    Validate { file: PathBuf },
    /// Check bindings and save a prepared plan on the server.
    Prepare { file: PathBuf },
    /// Show the prepared dependency graph.
    Graph { plan_id: String },
}

#[derive(Args, Debug, Clone)]
pub struct RunCommand {
    #[command(subcommand)]
    pub action: RunSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum RunSubcommand {
    /// Start a prepared plan from HEAD (override with CANICODE_BASE_BRANCH_REF).
    Start {
        plan_id: String,
        #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u8).range(1..=16))]
        concurrency: u8,
    },
    /// Show current run and phase approvals.
    Status { run_id: String },
    /// Stream revisions until completion or halt. With --json, emit one object per line.
    Watch { run_id: String },
    /// Show the durable state of one plan thread.
    Inspect { run_id: String, thread_id: String },
    Pause { run_id: String },
    Resume { run_id: String },
    Retry { run_id: String, thread_id: String },
    Cancel { run_id: String },
    /// Collect all thread evidence at one revision.
    Evidence { run_id: String },
    /// Mark a gate satisfied using a paired operator's CANICODE_SERVER_TOKEN.
    ResolveGate {
        run_id: String,
        gate_id: String,
        #[arg(long, value_name = "REF")]
        evidence: Option<String>,
        #[arg(long, value_name = "TEXT")]
        note: Option<String>,
    },
}

// ---------------- Hidden Preflight & SSH Helper ----------------

#[derive(Args, Debug, Clone)]
pub struct ServicePreflightArgs {
    #[arg(long = "database-path")]
    pub database_path: PathBuf,
    #[arg(long = "launcher-protocol")]
    pub launcher_protocol: i32,
}

#[derive(Args, Debug, Clone)]
pub struct SshHelperCommand {
    #[command(subcommand)]
    pub action: SshHelperSubcommand,
}

#[derive(Subcommand, Debug, Clone)]
pub enum SshHelperSubcommand {
    #[command(name = "pick-port")]
    PickPort,
    #[command(name = "wait-ready")]
    WaitReady { url: String, #[arg(long, default_value_t = 10)] timeout_secs: u64 },
    #[command(name = "runtime-port")]
    RuntimePort,
    #[command(name = "keep-server")]
    KeepServer,
    #[command(name = "update-remaining")]
    UpdateRemaining,
    #[command(name = "home-owned")]
    HomeOwned { path: PathBuf },
}
