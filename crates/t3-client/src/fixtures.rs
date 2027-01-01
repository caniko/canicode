use std::collections::BTreeMap;

use canicode_protocol::environment::ScopedThreadRef;
use canicode_protocol::primitives::{EnvironmentId, ThreadId};

use crate::actions::ConnectionPhase;
use crate::reducers::ClientState;
use crate::row_models::{
    HighlightToken, SidebarRowModel, SidebarThreadStatus, TimelineBlock, TimelineRole,
    TimelineRowModel,
};

/// Returns a deterministic view-independent authenticated workspace state shared by unit tests
/// and the P2.3 web renderer selection gate.
pub fn sample_authenticated_state() -> ClientState {
    let env_atlas = EnvironmentId::new("env-atlas").expect("valid env");
    let thread_gate = ScopedThreadRef {
        environment_id: env_atlas.clone(),
        thread_id: ThreadId::new("thread-p2-gate").expect("valid thread"),
    };
    let thread_drafts = ScopedThreadRef {
        environment_id: env_atlas.clone(),
        thread_id: ThreadId::new("thread-utf16-drafts").expect("valid thread"),
    };
    let thread_vt = ScopedThreadRef {
        environment_id: env_atlas.clone(),
        thread_id: ThreadId::new("thread-vt-replay").expect("valid thread"),
    };

    let sidebar_rows = vec![
        SidebarRowModel {
            thread_ref: thread_gate.clone(),
            title: "P2.3 Web Renderer Gate".to_owned(),
            project_label: "canicode".to_owned(),
            branch: Some("feat/shared-composer-drafts".to_owned()),
            status: SidebarThreadStatus::Working,
            unread: false,
            pinned: true,
        },
        SidebarRowModel {
            thread_ref: thread_drafts,
            title: "UTF-16 Draft Convergence".to_owned(),
            project_label: "canicode".to_owned(),
            branch: Some("feat/shared-composer-drafts".to_owned()),
            status: SidebarThreadStatus::Ready,
            unread: true,
            pinned: false,
        },
        SidebarRowModel {
            thread_ref: thread_vt,
            title: "Ghostty VT Replay & Reply".to_owned(),
            project_label: "canicode".to_owned(),
            branch: Some("main".to_owned()),
            status: SidebarThreadStatus::Waiting,
            unread: false,
            pinned: false,
        },
    ];

    let timeline_rows = sample_timeline_rows();

    ClientState {
        connections: BTreeMap::from([(env_atlas, ConnectionPhase::Connected)]),
        sidebar_rows,
        selected_thread: Some(thread_gate),
        timeline_rows,
        attached_terminal_id: Some("vt-primary".to_owned()),
        ..ClientState::default()
    }
}

/// Deterministic timeline fixture exercising markdown, syntax-highlighted code, LaTeX math,
/// architecture diagrams, and live VT sessions.
pub fn sample_timeline_rows() -> Vec<TimelineRowModel> {
    vec![
        TimelineRowModel {
            id: "row-1".to_owned(),
            role: TimelineRole::User,
            author_label: "Operator".to_owned(),
            timestamp_label: "12:00".to_owned(),
            blocks: vec![TimelineBlock::MarkdownText {
                text: "Verify one-way PlatformFuture boundaries, UTF-16 draft tie-breaking, and P2.3 browser gate parity.".to_owned(),
            }],
        },
        TimelineRowModel {
            id: "row-2".to_owned(),
            role: TimelineRole::Assistant,
            author_label: "Canicode".to_owned(),
            timestamp_label: "12:01".to_owned(),
            blocks: vec![
                TimelineBlock::MarkdownText {
                    text: "Transport exposes `PlatformFuture` (`BoxFuture` on native, `LocalBoxFuture` on Wasm) with zero `unsafe impl Send`.".to_owned(),
                },
                TimelineBlock::CodeBlock {
                    language: "rust".to_owned(),
                    source: "pub trait Transport: PlatformSendSync {\n    fn http_request<'a>(&'a self, req: HttpRequest) -> PlatformFuture<'a, Result<HttpResponse, TransportError>>;\n    fn open_websocket<'a>(&'a self, req: WebSocketConnectRequest) -> PlatformFuture<'a, Result<Box<dyn WebSocketStream>, TransportError>>;\n}".to_owned(),
                    tokens: vec![
                        HighlightToken { kind: "keyword".to_owned(), text: "pub trait".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: " ".to_owned() },
                        HighlightToken { kind: "type".to_owned(), text: "Transport".to_owned() },
                        HighlightToken { kind: "punct".to_owned(), text: ": ".to_owned() },
                        HighlightToken { kind: "type".to_owned(), text: "PlatformSendSync".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: " {\n    ".to_owned() },
                        HighlightToken { kind: "keyword".to_owned(), text: "fn".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: " ".to_owned() },
                        HighlightToken { kind: "fn".to_owned(), text: "http_request".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: "<'a>(&'a self, req: ".to_owned() },
                        HighlightToken { kind: "type".to_owned(), text: "HttpRequest".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: ") -> ".to_owned() },
                        HighlightToken { kind: "type".to_owned(), text: "PlatformFuture".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: "<'a, Result<HttpResponse, TransportError>>;\n    ".to_owned() },
                        HighlightToken { kind: "keyword".to_owned(), text: "fn".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: " ".to_owned() },
                        HighlightToken { kind: "fn".to_owned(), text: "open_websocket".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: "<'a>(&'a self, req: ".to_owned() },
                        HighlightToken { kind: "type".to_owned(), text: "WebSocketConnectRequest".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: ") -> ".to_owned() },
                        HighlightToken { kind: "type".to_owned(), text: "PlatformFuture".to_owned() },
                        HighlightToken { kind: "plain".to_owned(), text: "<'a, Result<Box<dyn WebSocketStream>, TransportError>>;\n}".to_owned() },
                    ],
                },
                TimelineBlock::MathBlock {
                    latex: r"\text{tie}(a, b) = \arg\max \left(\max(t_u, t_d),\; \mathbb{1}_{\text{del}},\; \text{utf16}(\text{origin}),\; \text{utf16}(\text{json})\right)".to_owned(),
                    display_mode: true,
                    rendered_text: "tie(a, b) = argmax( max(tᵤ, t_d), 𝟙_del, utf16(origin), utf16(json) )".to_owned(),
                },
                TimelineBlock::DiagramBlock {
                    format: "mermaid".to_owned(),
                    source: "graph LR\n  Shell[Host Shell] --> Core[t3-client]\n  Core --> Proto[canicode-protocol]\n  Shell --> VT[t3-terminal]".to_owned(),
                    title: "One-Way Crate Dependency Law".to_owned(),
                    nodes: vec![
                        "Host Shell".to_owned(),
                        "t3-client".to_owned(),
                        "canicode-protocol".to_owned(),
                        "t3-terminal".to_owned(),
                    ],
                    edges: vec![
                        (0, 1, "Transport + CacheStore".to_owned()),
                        (1, 2, "wire v2".to_owned()),
                        (0, 3, "Ghostty VT".to_owned()),
                    ],
                },
                TimelineBlock::TerminalBlock {
                    terminal_id: "vt-primary".to_owned(),
                    title: "Live VT Attach / Replay / Reply".to_owned(),
                    cols: 80,
                    rows: 12,
                },
            ],
        },
    ]
}
