#![forbid(unsafe_code)]

//! Rust port of `packages/provider-core/src/server/orchestrationInstructions.ts` (`Thread 9`),
//! aligned with `home/modules/ai/omp.nix`.
//!
//! Constrained workers (`scoped_write`, `checkout_read_only`, `supplied_only`) never receive
//! delegation or orchestration instructions, even when tools are advertised.
//! Consumed by `canicode-server` and `canicode-evals` (`Thread 24B`).

use canicode_protocol::primitives::ProviderInteractionMode;
use serde::{Deserialize, Serialize};

/// Worker execution profile controlling whether interactive orchestration guidance is emitted.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerProfile {
    #[default]
    Interactive,
    ScopedWrite,
    CheckoutReadOnly,
    SuppliedOnly,
}

impl WorkerProfile {
    pub const fn is_interactive(self) -> bool {
        matches!(self, Self::Interactive)
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Interactive => "interactive",
            Self::ScopedWrite => "scoped_write",
            Self::CheckoutReadOnly => "checkout_read_only",
            Self::SuppliedOnly => "supplied_only",
        }
    }
}

pub const fn is_interactive(profile: Option<WorkerProfile>) -> bool {
    match profile {
        None | Some(WorkerProfile::Interactive) => true,
        Some(
            WorkerProfile::ScopedWrite
            | WorkerProfile::CheckoutReadOnly
            | WorkerProfile::SuppliedOnly,
        ) => false,
    }
}

/// MCP tool exposure mode mirroring `packages/provider-core/src/server/mcpSession.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum McpToolExposureMode {
    #[serde(rename = "deferred")]
    Deferred,
    #[serde(rename = "deferred-proxy")]
    DeferredProxy,
}

pub fn parse_mcp_tool_exposure_mode(value: Option<&str>) -> Option<McpToolExposureMode> {
    match value.map(str::trim) {
        Some("deferred") => Some(McpToolExposureMode::Deferred),
        Some("deferred-proxy") => Some(McpToolExposureMode::DeferredProxy),
        _ => None,
    }
}

/// Shared delegation policy aligned verbatim with `home/modules/ai/omp.nix`.
pub const DELEGATION_POLICY: &str = "Native local helpers are only for unconstrained work in the same checkout. A named provider, model or effort, any isolation, scope or target, other settings, background work or an explicit `delegate_task` request requires app-owned `delegate_task`. If the exact grant is unavailable, report it and stop. Never weaken the request or fall back to a native helper, CLI or Workflow.";

/// Codex truncates individual instruction sections over 4,000 bytes.
pub const MAX_CODEX_SECTION_BYTES: usize = 4_000;

const SECTION_1_SUFFIX: &str = " Workflow only when asked.\n\
- `delegate_task`: another registered project \u{2192} `target.projectId`. Independent edits or separate PR \u{2192} `isolation:\"worktree\"`. Existing checkout review \u{2192} `isolation:\"existing_worktree\"` + `worktreePath` + `writeScope:{isolation:\"read_only\",paths:[]}`, not shell `cd`. Honor narrower grants.\n\
- \u{201c}Pass ONLY\u{201d} limits what you send in the fresh review prompt. Send just the listed material, no parent history. The reviewer may read the relevant checkout under an enforced read-only grant unless the request restricts access or tools.\n\
- For an explicitly requested supplied-only review, require a zero-checkout, zero-tool grant. Send only the complete relevant diff, base/head revisions and requested evidence. Never substitute checkout access, send secrets or silently truncate the patch.\n\
- Call `orchestrator_capabilities` before the first `delegate_task`. If an earlier turn lacked the required grant, check live once this turn before delegating or reporting a blocker. Otherwise repeat only after an error or a user-named provider change. Settings go in `target.options`. If the provider, model, effort or scope is unavailable, say so. Never weaken scope, switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in `task`.\n\
- Every new delegate review or re-check is a new `delegate_task` (brief, findings, objections), never a `t3_thread_send`. Fix small review findings yourself; start no delegate for them. When told to proceed without a delegate, or to run fewer, `task_cancel` the extras. Start no replacement.\n\
- Follow a running delegate's `next`. Don't poll it (`task_status`, `sleep`, watchers, Monitor, ScheduleWakeup). Stop a delegate run you replace or no longer need with `task_cancel`, never `t3_thread_interrupt` on a `childThreadId`.\n\
- As a subagent or child, do the work yourself. Start no subagents unless your task says to.";

const SECTION_2: &str = "- `t3_thread_launch` and `create_threads` make new top-level threads, only when the user asks for a new thread. \"Subagent\", \"delegate\", and \"parallel\" never mean one. Worktree thread: set `workspaceStrategy`. Honor a requested base. Otherwise independent work uses the default branch as `remote/branch` with `startFromOrigin:true`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No `workspaceStrategy`: project root, not your worktree.\n\
- Given a thread id, `t3_thread_read` it before you answer about it. Asked to settle a thread, this one too: `t3_thread_organize`.\n\
- Another machine: `t3_environment_links` lists linked ones. Pass its `environmentId` and that machine's `threadId` to T3 tools. Continuing this thread there: `t3_thread_handoff`, not a delegate.\n\
- Unlinked (\"delegate this to my vps\"): `t3_environment_link` with a `hint` from the user's words, never a pairing code in chat. No link tools: say to enable Settings \u{2192} Labs \u{2192} Linked environments.\n\
- In your reply, mention a thread by its `link`, verbatim, never a plain title or bare id.\n\
- A login, token, PIN, pairing code or sudo password only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. Sudo: if `sudo -n <cmd>` needs a password, use `delivery: \"file\"` and run `sudo -S -p '' <cmd> < \"$file\"`; the password takes stdin, so give other input as a file argument. Asked only to schedule: `schedule_task` without running its prompt.\n\
- Adding or changing an MCP server for T3 Code's agents: `t3_mcp_server_update`, never settings.json.\n\
- T3 tools may load late. Try the name once before you call it absent.";

const SECTION_3: &str = "### Visuals and preview\n\
\n\
- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to `html_preview`, then `html_render`. A screenshot on disk or a text description doesn't show it. Never start a server for it. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a `.png` file and its path, never `html_render`.\n\
- Never use `preview_*` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.";

fn interactive_sections(native_subagents: bool) -> Vec<String> {
    let lead_clause = if native_subagents {
        format!(
            "{DELEGATION_POLICY} For eligible local work use Claude `Agent` with `run_in_background:false` or Codex `spawn_agent`, then wait."
        )
    } else {
        "Use `delegate_task` for all subagents, even on your provider and model.".to_owned()
    };
    let section_1 = format!(
        "## T3 Code orchestration\n\nOrdinary coding tasks need no T3 tools.\n\n- {lead_clause}{SECTION_1_SUFFIX}"
    );
    vec![section_1, SECTION_2.to_owned(), SECTION_3.to_owned()]
}

/// Returns the self-contained orchestration instruction sections for interactive sessions,
/// or an empty list for constrained workers (`scoped_write`, `checkout_read_only`, `supplied_only`).
pub fn t3_code_orchestration_sections(
    native_subagents: bool,
    profile: Option<WorkerProfile>,
) -> Vec<String> {
    if is_interactive(profile) {
        interactive_sections(native_subagents)
    } else {
        Vec::new()
    }
}

/// Full default orchestration instruction block (`nativeSubagents = true`).
pub fn t3_code_orchestration_instructions() -> String {
    format!(
        "\n\n{}\n",
        t3_code_orchestration_sections(true, None).join("\n\n")
    )
}

pub const T3_CODE_BROWSER_TOOL_INSTRUCTIONS: &str = "\n\n## T3 Code browser\n\nWhen browser work was asked, `preview_*` is the browser you share with the user: `preview_status` first, then `preview_open` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or `preview_open` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.\n";

pub const T3_CODE_DEVICE_TOOLS: [&str; 4] = [
    "device_list",
    "device_open",
    "device_screenshot",
    "device_close",
];

fn device_tool_instructions(load_tools: &str) -> String {
    format!(
        "## T3 Code devices\n\
\n\
When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.{load_tools}\n\
1. Call `device_list` unless you have the device's `hostId` and `deviceId`.\n\
2. Call `device_open` with both. It returns an `agent-device` command bound to that device; if you lose it, call `device_open` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need `open <app>` first, and `help <command>` lists the options.\n\
3. Call `device_screenshot` to look at the screen.\n\
\n\
Never do those with `xcrun simctl`, `idb`, `adb`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as `simctl addmedia` or `simctl keychain add-root-cert`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device another way (ssh, simctl, a project script), skip these tools or close another session only when the user explicitly asks, and then do it. A recipe in a task you were delegated is not that ask. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails, tell the user and stop, unless they explicitly asked for another route. If the platform you need is unavailable, say so. When you delegate device work, pass the `hostId` and `deviceId` and tell the child to use `device_open`; never write ssh or simctl steps for the device into its task."
    )
}

/// Device guidance for sessions holding the `device` capability.
pub fn t3_code_device_tool_instructions() -> String {
    device_tool_instructions("")
}

/// Device guidance for Claude Code sessions that load deferred MCP tools via ToolSearch.
pub fn t3_code_device_tool_instructions_with_tool_search() -> String {
    let selected = T3_CODE_DEVICE_TOOLS
        .iter()
        .map(|tool| format!("mcp__t3-code__{tool}"))
        .collect::<Vec<_>>()
        .join(",");
    device_tool_instructions(&format!(" Load them with ToolSearch `select:{selected}`."))
}

pub const T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS: &str = "Deferred T3 tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any T3 tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `t3_thread_*`, `t3_project_*`, `t3_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

pub const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS: &str = "Only for non-delegation tools: if T3 tools are absent and `T3_ACP_MCP_NODE` is present, call them through the terminal: `ELECTRON_RUN_AS_NODE=1 \"$T3_ACP_MCP_NODE\" ${T3_ACP_MCP_ENTRYPOINT:+\"$T3_ACP_MCP_ENTRYPOINT\"} acp-mcp-call <tool> '<json>'` (`T3_ACP_MCP_ENTRYPOINT` is unset for a standalone executable). On Windows, pipe JSON to `& $env:T3_ACP_MCP_CALL <tool> -`, writing non-ASCII characters as `\\uXXXX` escapes. Never delegate through a CLI.";

pub const T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS: &str = "## T3 Code interaction mode: Default\n\nPrefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.";

pub const T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS: &str = "## T3 Code interaction mode: Plan\n\nInvestigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct T3AcpInstructionState {
    pub interaction_mode: ProviderInteractionMode,
    pub has_t3_mcp: bool,
    pub has_device_tools: bool,
    pub tool_exposure: Option<McpToolExposureMode>,
    /// A constrained worker must not receive orchestration, even if tools are advertised.
    pub worker_profile: Option<WorkerProfile>,
}

/// Instruction kinds an ACP provider instance can switch off; all are on by default.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct T3AcpInstructionSections {
    pub interaction_mode: bool,
    pub t3_tools: bool,
    pub runtime_info: bool,
    pub pull_request_linking: bool,
}

impl Default for T3AcpInstructionSections {
    fn default() -> Self {
        Self {
            interaction_mode: true,
            t3_tools: true,
            runtime_info: true,
            pull_request_linking: true,
        }
    }
}

/// ACP lacks system/developer fields; inject context on first prompt and tool/mode changes.
pub fn t3_acp_instructions_due(
    prompt: &str,
    state: &T3AcpInstructionState,
    previous_state: Option<&T3AcpInstructionState>,
) -> bool {
    // Native slash commands must remain at the start of the prompt.
    if prompt.trim_start().starts_with('/') {
        return false;
    }
    match previous_state {
        Some(prev) => !(prev.interaction_mode == state.interaction_mode
            && prev.has_t3_mcp == state.has_t3_mcp
            && prev.has_device_tools == state.has_device_tools
            && prev.worker_profile == state.worker_profile
            && prev.tool_exposure == state.tool_exposure),
        None => true,
    }
}

pub fn t3_acp_prompt_with_instructions(
    prompt: &str,
    state: &T3AcpInstructionState,
    previous_state: Option<&T3AcpInstructionState>,
    sections: Option<&T3AcpInstructionSections>,
) -> String {
    if !t3_acp_instructions_due(prompt, state, previous_state) {
        return prompt.to_owned();
    }
    let sections = sections.copied().unwrap_or_default();
    let mut instructions: Vec<String> = Vec::new();
    if sections.interaction_mode {
        instructions.push(match state.interaction_mode {
            ProviderInteractionMode::Plan => T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS.to_owned(),
            ProviderInteractionMode::Default => T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS.to_owned(),
        });
    }
    if state.has_t3_mcp && is_interactive(state.worker_profile) && sections.t3_tools {
        instructions.push(T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim().to_owned());
        if state.has_device_tools {
            instructions.push(t3_code_device_tool_instructions());
        }
        instructions.push(t3_code_orchestration_instructions().trim().to_owned());
        if state.tool_exposure == Some(McpToolExposureMode::DeferredProxy) {
            instructions.push(T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS.to_owned());
        }
        instructions.push(T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS.to_owned());
    }
    if instructions.is_empty() {
        return prompt.to_owned();
    }
    format!(
        "<t3_code_instructions>\n{}\n</t3_code_instructions>\n\n<user_request>\n{prompt}\n</user_request>",
        instructions.join("\n\n")
    )
}

fn orchestration_instructions(has_device_tools: bool) -> String {
    let base = t3_code_orchestration_instructions();
    if has_device_tools {
        format!("{base}\n{}\n", t3_code_device_tool_instructions())
    } else {
        base
    }
}

fn prepend_t3_orchestration_instructions(prompt: &str, instructions: &str) -> String {
    format!(
        "<t3_code_orchestration_instructions>{}</t3_code_orchestration_instructions>\n\n<user_request>\n{prompt}\n</user_request>",
        instructions.trim()
    )
}

#[derive(Clone, Copy, Debug)]
pub struct T3OrchestrationPromptInput<'a> {
    pub prompt: &'a str,
    pub has_t3_mcp: bool,
    pub has_device_tools: bool,
    pub worker_profile: Option<WorkerProfile>,
    pub orchestration_delivered: bool,
    pub device_instructions_delivered: bool,
    pub provider_instructions: Option<&'a str>,
    pub provider_instructions_delivered: bool,
}

/// For providers whose instructions ride on the prompt, so a compacted conversation loses them.
pub fn t3_orchestration_prompt(input: &T3OrchestrationPromptInput<'_>) -> String {
    if !input.has_t3_mcp || !is_interactive(input.worker_profile) {
        return input.prompt.to_owned();
    }
    let mut parts: Vec<String> = Vec::new();
    if !input.orchestration_delivered {
        parts.push(
            orchestration_instructions(input.has_device_tools)
                .trim()
                .to_owned(),
        );
    } else if input.has_device_tools && !input.device_instructions_delivered {
        parts.push(t3_code_device_tool_instructions().trim().to_owned());
    }
    if !input.provider_instructions_delivered
        && let Some(provider_instructions) = input.provider_instructions
    {
        parts.push(provider_instructions.trim().to_owned());
    }
    if parts.is_empty() {
        input.prompt.to_owned()
    } else {
        prepend_t3_orchestration_instructions(input.prompt, &parts.join("\n\n"))
    }
}

pub fn t3_orchestration_system_prompt(
    has_t3_mcp: bool,
    has_device_tools: bool,
    worker_profile: Option<WorkerProfile>,
) -> Option<String> {
    (has_t3_mcp && is_interactive(worker_profile))
        .then(|| orchestration_instructions(has_device_tools))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn exact_clause_parity_with_thread9_prompts() {
        use sha2::{Digest, Sha256};

        // Captured from the bridge's exported functions, not its template source or escaping.
        let digest = |text: &str| hex::encode(Sha256::digest(text.as_bytes()));
        for (native, expected) in [
            (true, "e6a617882253f2e425983f581e881413e6c94667a0c7994c59eca36b259d8579"),
            (false, "517cc04123e64eb3f6ea488bee699d6c3af623e17ebe3abc2d12bba072f4172e"),
        ] {
            let sections = t3_code_orchestration_sections(native, None);
            assert_eq!(sections.len(), 3);
            assert!(sections.iter().all(|section| section.len() <= MAX_CODEX_SECTION_BYTES));
            assert_eq!(digest(&sections.join("\n\n")), expected);
        }
        for (interaction_mode, expected) in [
            (ProviderInteractionMode::Default, "a0ba1ed6059cf1ce823bd9f7414d3721f8a9ef2d8a7f82e4b5d922a57d51b050"),
            (ProviderInteractionMode::Plan, "ce55494a0d737ef3a1abf6c55f3679a8c84b3472df813cbff066c6b0c69c2d3e"),
        ] {
            let state = T3AcpInstructionState {
                interaction_mode,
                has_t3_mcp: true,
                has_device_tools: true,
                tool_exposure: Some(McpToolExposureMode::DeferredProxy),
                worker_profile: None,
            };
            let prompt = t3_acp_prompt_with_instructions("qualification", &state, None, None);
            assert_eq!(digest(&prompt), expected);
        }
        assert_eq!(
            digest(&t3_code_device_tool_instructions_with_tool_search()),
            "65a07cc5e464bf12c09f6d8078fdddd841b34c3becbf01f4bb2e1c21cc81449a"
        );
    }

    #[test]
    fn constrained_workers_omit_delegation_and_orchestration_instructions() {
        for profile in [
            WorkerProfile::ScopedWrite,
            WorkerProfile::CheckoutReadOnly,
            WorkerProfile::SuppliedOnly,
        ] {
            assert!(t3_code_orchestration_sections(true, Some(profile)).is_empty());
            assert!(t3_code_orchestration_sections(false, Some(profile)).is_empty());
            assert_eq!(t3_orchestration_system_prompt(true, true, Some(profile)), None);

            let prompt = "Review the supplied diff verbatim.";
            let out = t3_orchestration_prompt(&T3OrchestrationPromptInput {
                prompt,
                has_t3_mcp: true,
                has_device_tools: true,
                worker_profile: Some(profile),
                orchestration_delivered: false,
                device_instructions_delivered: false,
                provider_instructions: Some("Extra guidance."),
                provider_instructions_delivered: false,
            });
            assert_eq!(out, prompt);

            let acp_state = T3AcpInstructionState {
                interaction_mode: ProviderInteractionMode::Default,
                has_t3_mcp: true,
                has_device_tools: true,
                tool_exposure: Some(McpToolExposureMode::DeferredProxy),
                worker_profile: Some(profile),
            };
            let acp_out = t3_acp_prompt_with_instructions(prompt, &acp_state, None, None);
            assert!(!acp_out.contains("## T3 Code orchestration"));
            assert!(!acp_out.contains("delegate_task"));
            assert!(!acp_out.contains("## T3 Code devices"));
            assert!(!acp_out.contains("acp-mcp-call"));

            // With interaction_mode disabled (supplied_only zero-framing), prompt is completely untouched.
            let acp_raw = t3_acp_prompt_with_instructions(
                prompt,
                &acp_state,
                None,
                Some(&T3AcpInstructionSections {
                    interaction_mode: false,
                    t3_tools: true,
                    runtime_info: false,
                    pull_request_linking: false,
                }),
            );
            assert_eq!(acp_raw, prompt);
        }
    }

    #[test]
    fn interactive_device_provider_and_acp_diffing_matches_ts_tests() {
        let sys_with_dev = t3_orchestration_system_prompt(true, true, None).unwrap();
        assert!(sys_with_dev.contains(&t3_code_device_tool_instructions()));
        let sys_no_dev = t3_orchestration_system_prompt(true, false, None).unwrap();
        assert!(!sys_no_dev.contains("## T3 Code devices"));
        assert_eq!(t3_orchestration_system_prompt(false, true, None), None);

        let first_with_dev = t3_orchestration_prompt(&T3OrchestrationPromptInput {
            prompt: "Check the login screen.",
            has_t3_mcp: true,
            has_device_tools: true,
            worker_profile: None,
            orchestration_delivered: false,
            device_instructions_delivered: false,
            provider_instructions: None,
            provider_instructions_delivered: false,
        });
        assert!(first_with_dev.contains(&t3_code_device_tool_instructions()));

        let later_not_delivered = t3_orchestration_prompt(&T3OrchestrationPromptInput {
            prompt: "Check the login screen.",
            has_t3_mcp: true,
            has_device_tools: true,
            worker_profile: None,
            orchestration_delivered: true,
            device_instructions_delivered: false,
            provider_instructions: None,
            provider_instructions_delivered: false,
        });
        assert!(later_not_delivered.contains(&t3_code_device_tool_instructions()));
        assert!(!later_not_delivered.contains(t3_code_orchestration_instructions().trim()));

        let later_delivered = t3_orchestration_prompt(&T3OrchestrationPromptInput {
            prompt: "Check the login screen.",
            has_t3_mcp: true,
            has_device_tools: true,
            worker_profile: None,
            orchestration_delivered: true,
            device_instructions_delivered: true,
            provider_instructions: None,
            provider_instructions_delivered: false,
        });
        assert_eq!(later_delivered, "Check the login screen.");

        // ACP state diffing + slash command bypass + deferred-proxy
        let base_state = T3AcpInstructionState {
            interaction_mode: ProviderInteractionMode::Default,
            has_t3_mcp: true,
            has_device_tools: false,
            tool_exposure: None,
            worker_profile: None,
        };
        let with_devices = t3_acp_prompt_with_instructions(
            "Check the login screen.",
            &T3AcpInstructionState {
                has_device_tools: true,
                ..base_state
            },
            Some(&base_state),
            None,
        );
        assert!(with_devices.contains(&t3_code_device_tool_instructions()));
        assert_eq!(
            t3_acp_prompt_with_instructions("Again.", &base_state, Some(&base_state), None),
            "Again."
        );
        assert_eq!(
            t3_acp_prompt_with_instructions("  /help", &base_state, None, None),
            "  /help"
        );
        let with_proxy = t3_acp_prompt_with_instructions(
            "Render a chart.",
            &T3AcpInstructionState {
                tool_exposure: Some(McpToolExposureMode::DeferredProxy),
                ..base_state
            },
            None,
            None,
        );
        assert!(with_proxy.contains("including `delegate_task`"));
        assert!(with_proxy.contains("tool_call({ name, arguments })"));
    }

    #[test]
    fn delegation_policy_matches_omp_nix_when_present() {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let root = std::env::var_os(crate::fleetix::ENV_CANIX_REPO_ROOT)
            .map(PathBuf::from)
            .or_else(|| {
                manifest
                    .ancestors()
                    .find(|path| path.ends_with("projects"))?
                    .parent()
                    .map(PathBuf::from)
            });
        if let Some(root) = root
            && let Ok(contents) = std::fs::read_to_string(root.join("home/modules/ai/omp.nix"))
        {
            assert!(
                contents.contains(DELEGATION_POLICY),
                "DELEGATION_POLICY drifted from omp.nix"
            );
            assert!(contents.contains(
                "“Pass ONLY” limits what you send in the fresh review prompt. Send just the listed material, no parent history. The reviewer may read the relevant checkout under an enforced read-only grant unless the request restricts access or tools."
            ));
            assert!(contents.contains(
                "For an explicitly requested supplied-only review, require a zero-checkout, zero-tool grant. Send only the complete relevant diff, base/head revisions and requested evidence. Never substitute checkout access, send secrets or silently truncate the patch."
            ));
        }
    }
}
