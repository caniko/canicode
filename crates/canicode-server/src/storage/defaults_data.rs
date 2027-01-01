//! Canonical server default payloads matching the frozen P0 Node bridge.

pub const BRIDGE_SERVER_VERSION: &str = "0.1.13";

pub const KEYBINDINGS_MIGRATIONS_DEFAULT: &str = "composer.sendBackground:mod+enter\n";

pub const DEFAULT_KEYBINDINGS_JSON: &str = r####"[
  {
    "key": "mod+b",
    "command": "sidebar.toggle"
  },
  {
    "key": "f6",
    "command": "workspace.focusNext"
  },
  {
    "key": "shift+f6",
    "command": "workspace.focusPrevious"
  },
  {
    "key": "mod+f6",
    "command": "workspace.focusNext"
  },
  {
    "key": "mod+shift+f6",
    "command": "workspace.focusPrevious"
  },
  {
    "key": "mod+[",
    "command": "navigation.back",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+]",
    "command": "navigation.forward",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+j",
    "command": "terminal.toggle"
  },
  {
    "key": "mod+alt+b",
    "command": "rightPanel.toggle"
  },
  {
    "key": "mod+alt+e",
    "command": "rightPanel.toggleMaximized"
  },
  {
    "key": "mod+shift+b",
    "command": "threadPanel.toggle",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+t",
    "command": "rightPanel.new",
    "when": "rightPanelOpen && !terminalFocus"
  },
  {
    "key": "mod+d",
    "command": "terminal.split",
    "when": "terminalFocus"
  },
  {
    "key": "mod+shift+d",
    "command": "terminal.splitVertical",
    "when": "terminalFocus"
  },
  {
    "key": "mod+shift+d",
    "command": "composer.dictation",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+n",
    "command": "terminal.new",
    "when": "terminalFocus"
  },
  {
    "key": "mod+w",
    "command": "terminal.close",
    "when": "terminalFocus"
  },
  {
    "key": "ctrl+alt+[",
    "command": "terminal.previous",
    "when": "terminalFocus && !isMac"
  },
  {
    "key": "ctrl+alt+]",
    "command": "terminal.next",
    "when": "terminalFocus && !isMac"
  },
  {
    "key": "mod+w",
    "command": "rightPanel.close",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+t",
    "command": "view.reopenClosed"
  },
  {
    "key": "mod+d",
    "command": "diff.toggle",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+j",
    "command": "preview.toggle"
  },
  {
    "key": "mod+r",
    "command": "preview.refresh",
    "when": "previewFocus"
  },
  {
    "key": "mod+l",
    "command": "preview.focusUrl",
    "when": "previewFocus"
  },
  {
    "key": "mod+=",
    "command": "preview.zoomIn",
    "when": "previewFocus"
  },
  {
    "key": "mod++",
    "command": "preview.zoomIn",
    "when": "previewFocus"
  },
  {
    "key": "mod+-",
    "command": "preview.zoomOut",
    "when": "previewFocus"
  },
  {
    "key": "mod+0",
    "command": "preview.resetZoom",
    "when": "previewFocus"
  },
  {
    "key": "mod+f",
    "command": "preview.find",
    "when": "previewFocus"
  },
  {
    "key": "mod+k",
    "command": "commandPalette.toggle",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+p",
    "command": "filePicker.toggle",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+f",
    "command": "projectSearch.toggle",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+u",
    "command": "usage.open",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+alt+a",
    "command": "theme.select",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+alt+shift+a",
    "command": "appearance.cycle",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+alt+shift+e",
    "command": "chat.fullTranscript.toggle",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+alt+shift+t",
    "command": "themeEditor.toggle"
  },
  {
    "key": "mod+s",
    "command": "composer.stash",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+enter",
    "command": "thread.steerQueuedMessage",
    "when": "!terminalFocus"
  },
  {
    "key": "alt+arrowup",
    "command": "thread.editQueuedMessage",
    "when": "composerFocus"
  },
  {
    "key": "mod+enter",
    "command": "composer.sendAlternate",
    "when": "composerFocus && turnRunning"
  },
  {
    "key": "mod+enter",
    "command": "composer.sendBackground",
    "when": "composerFocus && draftThreadRoute"
  },
  {
    "key": "mod+alt+enter",
    "command": "composer.sendBackground",
    "when": "composerFocus && draftThreadRoute"
  },
  {
    "key": "mod+alt+enter",
    "command": "composer.sendAndNewThread",
    "when": "composerFocus && !draftThreadRoute"
  },
  {
    "key": "mod+n",
    "command": "chat.new",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+o",
    "command": "chat.new",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+n",
    "command": "chat.newLocal",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+alt+n",
    "command": "chat.newWithoutProject",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+f",
    "command": "chat.find",
    "when": "!terminalFocus && !previewFocus"
  },
  {
    "key": "mod+shift+m",
    "command": "modelPicker.toggle",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+h",
    "command": "composer.host",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+e",
    "command": "composer.effort",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+a",
    "command": "composer.mode",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+x",
    "command": "composer.workspace",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+g",
    "command": "composer.branch",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+l",
    "command": "composer.previousWorktree",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+k",
    "command": "pullRequest.copyNumber",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+arrowup",
    "command": "modelPicker.previousProvider",
    "when": "modelPickerOpen"
  },
  {
    "key": "mod+shift+arrowdown",
    "command": "modelPicker.nextProvider",
    "when": "modelPickerOpen"
  },
  {
    "key": "mod+o",
    "command": "editor.openFavorite"
  },
  {
    "key": "mod+shift+[",
    "command": "thread.previous"
  },
  {
    "key": "mod+shift+]",
    "command": "thread.next"
  },
  {
    "key": "cmd+shift+[",
    "command": "terminal.previous",
    "when": "terminalFocus && isMac"
  },
  {
    "key": "cmd+shift+]",
    "command": "terminal.next",
    "when": "terminalFocus && isMac"
  },
  {
    "key": "mod+shift+c",
    "command": "thread.copyReference",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+s",
    "command": "thread.settle",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+shift+p",
    "command": "thread.pin",
    "when": "!terminalFocus"
  },
  {
    "key": "mod+z",
    "command": "thread.undo",
    "when": "!terminalFocus && !editableFocus"
  },
  {
    "key": "mod+1",
    "command": "thread.jump.1",
    "when": "!modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+2",
    "command": "thread.jump.2",
    "when": "!modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+3",
    "command": "thread.jump.3",
    "when": "!modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+4",
    "command": "thread.jump.4",
    "when": "!modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+5",
    "command": "thread.jump.5",
    "when": "!modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+6",
    "command": "thread.jump.6",
    "when": "!modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+7",
    "command": "thread.jump.7",
    "when": "!modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+8",
    "command": "thread.jump.8",
    "when": "!modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+9",
    "command": "thread.jump.9",
    "when": "!modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+1",
    "command": "modelPicker.jump.1",
    "when": "modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+2",
    "command": "modelPicker.jump.2",
    "when": "modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+3",
    "command": "modelPicker.jump.3",
    "when": "modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+4",
    "command": "modelPicker.jump.4",
    "when": "modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+5",
    "command": "modelPicker.jump.5",
    "when": "modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+6",
    "command": "modelPicker.jump.6",
    "when": "modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+7",
    "command": "modelPicker.jump.7",
    "when": "modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+8",
    "command": "modelPicker.jump.8",
    "when": "modelPickerOpen && isDesktop"
  },
  {
    "key": "mod+9",
    "command": "modelPicker.jump.9",
    "when": "modelPickerOpen && isDesktop"
  },
  {
    "key": "c",
    "command": "usage.cost",
    "when": "usagePageOpen"
  },
  {
    "key": "t",
    "command": "usage.tokens",
    "when": "usagePageOpen"
  },
  {
    "key": "l",
    "command": "usage.limits",
    "when": "usagePageOpen"
  },
  {
    "key": "mod+shift+1",
    "command": "usage.period.day",
    "when": "usagePageOpen"
  },
  {
    "key": "mod+shift+2",
    "command": "usage.period.week",
    "when": "usagePageOpen"
  },
  {
    "key": "mod+shift+3",
    "command": "usage.period.month",
    "when": "usagePageOpen"
  },
  {
    "key": "mod+shift+4",
    "command": "usage.period.quarter",
    "when": "usagePageOpen"
  }
]
"####;

pub const OMP_STOP_EXTENSION_SOURCE: &str = r####"import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

export default function t3StopExtension(pi) {
  const dir = process.env.T3_OMP_STOP_DIR;
  if (!dir) return;
  let timer;
  pi.on("agent_start", async (_event, ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    if (ctx.agent?.kind !== "sub" || !file) return;
    const marker = join(dir, createHash("sha256").update(file).digest("hex"));
    clearInterval(timer);
    timer = setInterval(() => {
      if (!existsSync(marker)) return;
      rmSync(marker, { force: true });
      ctx.abort();
    }, 500);
  });
  pi.on("agent_end", async () => {
    clearInterval(timer);
    timer = undefined;
  });
}
"####;

pub const DEFAULT_CLAUDE_MODELS_JSON: &str = r####"[{"slug":"claude-opus-5-5","name":"Claude Opus 5.5","aliases":["opus","opus-5.5","claude-opus-5.5"],"isCustom":false,"isDefault":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium","isDefault":true},{"id":"high","label":"High"},{"id":"xhigh","label":"Extra High"},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"ultracode","label":"Ultracode","type":"boolean"},{"id":"fastMode","label":"Fast Mode","type":"boolean"}]}},{"slug":"claude-sonnet-5-5","name":"Claude Sonnet 5.5","aliases":["sonnet","sonnet-5.5","claude-sonnet-5.5"],"isCustom":false,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High","isDefault":true},{"id":"xhigh","label":"Extra High"},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"ultracode","label":"Ultracode","type":"boolean"}]}},{"slug":"claude-fable-5-2","name":"Claude Fable 5.2","aliases":["fable","fable-5.2","claude-fable-5.2"],"isCustom":false,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium","isDefault":true},{"id":"high","label":"High"},{"id":"xhigh","label":"Extra High"},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"ultracode","label":"Ultracode","type":"boolean"},{"id":"fastMode","label":"Fast Mode","type":"boolean"}]}},{"slug":"claude-fable-5-1","name":"Claude Fable 5.1","aliases":["fable-5.1","claude-fable-5.1"],"isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium","isDefault":true},{"id":"high","label":"High"},{"id":"xhigh","label":"Extra High"},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"ultracode","label":"Ultracode","type":"boolean"}]}},{"slug":"claude-fable-5","name":"Claude Fable 5","isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium","isDefault":true},{"id":"high","label":"High"},{"id":"xhigh","label":"Extra High"},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"ultracode","label":"Ultracode","type":"boolean"}]}},{"slug":"claude-opus-5","name":"Claude Opus 5","aliases":["opus-5","claude-opus-5.0","claude-opus-5-0"],"isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High","isDefault":true},{"id":"xhigh","label":"Extra High"},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"ultracode","label":"Ultracode","type":"boolean"},{"id":"fastMode","label":"Fast Mode","type":"boolean"}]}},{"slug":"claude-opus-4-8","name":"Claude Opus 4.8","aliases":["opus-4.8","claude-opus-4.8"],"isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High","isDefault":true},{"id":"xhigh","label":"Extra High"},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"ultracode","label":"Ultracode","type":"boolean"},{"id":"fastMode","label":"Fast Mode","type":"boolean"}]}},{"slug":"claude-opus-4-7","name":"Claude Opus 4.7","aliases":["opus-4.7","claude-opus-4.7"],"isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High"},{"id":"xhigh","label":"Extra High","isDefault":true},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"fastMode","label":"Fast Mode","type":"boolean"}]}},{"slug":"claude-opus-4-6","name":"Claude Opus 4.6","aliases":["opus-4.6","claude-opus-4.6","claude-opus-4-6-20251117"],"isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High","isDefault":true},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"fastMode","label":"Fast Mode","type":"boolean"},{"id":"contextWindow","label":"Context Window","type":"select","options":[{"id":"200k","label":"200k"},{"id":"1m","label":"1M","isDefault":true}]}]}},{"slug":"claude-opus-4-5","name":"Claude Opus 4.5","isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High","isDefault":true},{"id":"max","label":"Max"}]},{"id":"fastMode","label":"Fast Mode","type":"boolean"}]}},{"slug":"claude-sonnet-5","name":"Claude Sonnet 5","aliases":["sonnet-5","claude-sonnet-5.0","claude-sonnet-5-0"],"isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High","isDefault":true},{"id":"xhigh","label":"Extra High"},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]}]}},{"slug":"claude-sonnet-4-6","name":"Claude Sonnet 4.6","aliases":["sonnet-4.6","claude-sonnet-4.6","claude-sonnet-4-6-20251117"],"isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium"},{"id":"high","label":"High","isDefault":true},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"contextWindow","label":"Context Window","type":"select","options":[{"id":"200k","label":"200k","isDefault":true},{"id":"1m","label":"1M"}]}]}},{"slug":"claude-haiku-5-5","name":"Claude Haiku 5.5","aliases":["haiku","haiku-5.5","claude-haiku-5.5"],"isCustom":false,"capabilities":{"optionDescriptors":[{"id":"effort","label":"Reasoning","type":"select","options":[{"id":"low","label":"Low"},{"id":"medium","label":"Medium","isDefault":true},{"id":"high","label":"High"},{"id":"xhigh","label":"Extra High"},{"id":"max","label":"Max"},{"id":"ultrathink","label":"Ultrathink"}],"promptInjectedValues":["ultrathink"]},{"id":"ultracode","label":"Ultracode","type":"boolean"}]}},{"slug":"claude-haiku-4-5","name":"Claude Haiku 4.5","aliases":["haiku-4.5","claude-haiku-4.5","claude-haiku-4-5-20251001"],"isCustom":false,"isLegacy":true,"capabilities":{"optionDescriptors":[{"id":"thinking","label":"Thinking","type":"boolean","currentValue":true}]}}]"####;

pub const DEFAULT_SERVER_SETTINGS_JSON: &str = r####"{"favorites":null,"providerModelPreferences":null,"worktreeCleanup":null,"storageCleanup":{"worktreeKeepWhen":"uncommitted-changes","worktreeAfterDays":null,"worktreeSettledAfterDays":null,"worktreeOnMerge":false,"worktreeOnDelete":false,"worktreeUnchanged":false,"browserArtifactsAfterDays":null,"logsAfterDays":null},"worktreesDirectory":"","fastWorktreeCheckout":false,"previousWorktreesDirectories":[],"responseStreamingMode":"paragraph","agentFeedback":{"mode":"off"},"enableProviderUpdateChecks":false,"continueThreadsAfterServerUpdate":true,"keepAwakeWhileAgentsWork":true,"requireConnectDeviceApproval":true,"enableAgentBrowserAccess":true,"enablePreviewTunnel":true,"cloudSpeechCredentials":{"openai":"","xai":"","openrouter":""},"speechModelId":"handy-computer/parakeet-unified-en-0.6b-gguf","speechAcceleration":"auto","speechModelUnloadTimeout":"min_15","speechProjectCustomWords":[],"autopilotSystemPrompt":"Identify the latest human-authorized request in each thread. Respect later stops and scope changes. Compare the request with verified results. Prioritize unfinished local work, name blockers, and stop when the request is satisfied. Never invent work to fill time.","autopilotOrchestratorModelSelection":null,"autopilotSuborchestratorModelSelection":null,"speechPostProcessingModelSelection":null,"projectAgentBrowserAccessOverrides":{},"defaultAutoPull":false,"defaultProjectScripts":[],"projectScriptOverrides":{},"projectAutoPullOverrides":{},"defaultModelSelection":null,"fallbackModelSelection":null,"defaultRuntimeMode":"full-access","projectSettingsOverrides":{},"projectSettingsFolded":false,"providerDisplayNamesMigrated":true,"enableAgentDeviceAccess":false,"enableDeviceSupport":false,"deviceOnboardingCompleted":false,"githubStarPromptDismissed":false,"deviceHosts":[],"easDeviceHosts":[],"simlockDeviceHosts":[],"simlockDeviceHostsEnabled":false,"sidebarAutoSettleAfterDays":7,"compactIdleThreads":false,"idleCompaction":"onReturn","snoozeLimitedThreads":false,"autoResumeLimitedThreads":false,"snoozePresets":[{"kind":"after","minutes":60},{"kind":"after","minutes":180},{"kind":"at","day":"today","time":"18:00"},{"kind":"at","day":"tomorrow","time":"09:00"},{"kind":"at","day":"monday","time":"09:00"}],"hiddenThreadTags":[],"hideTaggedThreads":false,"guestSharingEnabled":false,"linkedEnvironmentsEnabled":false,"workflowsEnabled":false,"workflowSkippedRunsKept":500,"promptSuggestionsEnabled":false,"mcpGatewayEnabled":false,"sidebarAutoSettleKeepPullRequests":false,"sidebarAutoSettleOnMerge":true,"backgroundActivity":{"schemaVersion":1,"profile":"balanced","overrides":{}},"automaticGitFetchInterval":30000,"providerHealthRefreshInterval":300000,"backgroundActivityProfile":"balanced","defaultTheme":"","defaultThemeSetAt":"","defaultAppearance":"","defaultAppearanceSetAt":"","environmentIcon":null,"newWorktreesStartFromOrigin":true,"worktreeSubmodules":null,"addProjectBaseDirectory":"","ghqCloneLayout":false,"textGenerationModelSelection":{"instanceId":"codex","model":"gpt-6-luna","options":[{"id":"reasoningEffort","value":"low"}]},"threadTitleInstructions":"","branchNamingMode":"static","branchNamePrefix":"t3","branchNameInstructions":"","removeAgentCreditsOnMerge":false,"sourceControlWritingStyle":{"mode":"repo_conventions","customInstructions":"","followChangeRequestTemplates":true},"sourceControlWriterModelSelection":null,"reviewGuidesEnabled":false,"reviewGuideModelSelection":null,"reviewGuideInstructions":"","pullRequestMergeMethod":null,"providerInstances":{},"observability":{"otlpTracesUrl":"","otlpMetricsUrl":"","otlpLogsUrl":""},"sourceControlHosts":{},"offeredSourceControlProviders":{},"usageLimitSources":{},"textGenerators":{},"secretProviders":{},"usageHistoryRetentionDays":92,"usagePriceOverrides":{},"usageModelAliases":{},"mcpServers":{},"disabledSkills":[]}"####;
