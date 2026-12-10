import {
  ChatAttachmentId,
  CheckpointId,
  CheckpointScopeId,
  MessageId,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  RunId,
  ThreadId,
  TurnItemId,
  type ChatImageAttachment,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { formatCleanedThreadTranscript } from "./threadTranscript.ts";

const parent = ThreadId.make("private-parent-id");
const child = ThreadId.make("private-child-id");
const driver = ProviderDriverKind.make("codex");
const updatedAt = DateTime.makeUnsafe("2026-03-08T10:12:30Z");
const transcript = { title: " Fix the build ", updatedAt };
const base = {
  runId: null,
  nodeId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: null,
  completedAt: updatedAt,
  updatedAt,
} as const;

type ItemPayload<T = OrchestrationV2TurnItem> = T extends OrchestrationV2TurnItem
  ? Omit<T, keyof typeof base | "id" | "threadId" | "providerThreadId">
  : never;

function row(
  itemId: string,
  payload: ItemPayload,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"] = "local",
  runId: RunId | null = null,
): OrchestrationV2ProjectedTurnItem {
  const id = TurnItemId.make(itemId);
  const threadId = visibility === "local" ? child : parent;
  return {
    position: 0,
    visibility,
    sourceThreadId: threadId,
    sourceItemId: id,
    item:
      payload.type === "fork"
        ? { ...base, id, threadId, runId, ...payload }
        : { ...base, id, threadId, runId, providerThreadId: null, ...payload },
  };
}

const user = {
  type: "user_message",
  messageId: MessageId.make("user-message"),
  createdBy: "user",
  creationSource: "web",
  inputIntent: "turn_start",
  attachments: [],
} as const;
const assistant = {
  type: "assistant_message",
  messageId: MessageId.make("assistant-message"),
  streaming: false,
} as const;
const fork = {
  type: "fork",
  source: { type: "run", threadId: parent, runId: RunId.make("private-fork-run") },
  targetThreadId: child,
} as const;
const screenshot = {
  type: "image",
  id: ChatAttachmentId.make("private-screenshot-id"),
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 40,
  source: {
    kind: "snap-shot",
    capturedAt: "2026-03-08T10:12:30Z",
    appName: "private-app-name",
    windowTitle: "private-window-title",
    accessibleText: "private-accessibility-tree",
    appIconDataUrl: "data:image/png;base64,c2VjcmV0",
  },
} as const satisfies ChatImageAttachment;

it("keeps conversation and actionable outcomes, with a more compact AI format", () => {
  const run = RunId.make("run-1");
  const code = "- Example:\n\n  ~~~~ts  \n  const x = 1;  \n\n\n\n  const y = 2;\n  ~~~~";
  const proseWithCode = `Here is the fix.  \n  \n\n\n${code}`;
  const items = [
    row("inherited", { ...user, text: "  The build broke.  " }, "inherited"),
    row("fork", fork, "synthetic"),
    row(
      "user",
      {
        ...user,
        text: " Please fix it. ",
        senderThreadId: parent,
        attachments: [
          screenshot,
          {
            type: "file",
            id: ChatAttachmentId.make("private-file-id"),
            name: "build.log",
            mimeType: "text/plain",
            sizeBytes: 42,
          },
        ],
      },
      "local",
      run,
    ),
    row(
      "plan",
      {
        type: "proposed_plan",
        planId: PlanId.make("plan"),
        markdown: "1. patch\n2. test",
        streaming: false,
      },
      "local",
      run,
    ),
    row(
      "questions",
      {
        type: "user_input_request",
        requestId: RuntimeRequestId.make("questions"),
        questions: [
          {
            id: "mode",
            header: "Mode",
            question: "Which mode?",
            options: [{ label: "Debug", value: "1", description: "More logs" }],
          },
        ],
        questionAnswer: {
          requestId: "questions",
          answers: { mode: { answers: ["1"] } },
          attachmentsByQuestionId: {},
        },
      },
      "local",
      run,
    ),
    row(
      "edit-1",
      {
        type: "file_change",
        fileName: "/workspace/repo/a.ts",
        additions: 2,
        deletions: 1,
        diffStr: "private-diff",
        oldStr: "private-old",
        newStr: "private-new",
      },
      "local",
      run,
    ),
    row("successful", {
      type: "command_execution",
      input: "private-successful-command",
      exitCode: 0,
    }),
    row(
      "edit-2",
      {
        type: "file_change",
        fileName: "private-fallback-path",
        changes: [
          { operation: "update", path: "/workspace/repo/a.ts" },
          { operation: "add", path: "/workspace/repo/b  copy.ts" },
        ],
      },
      "local",
      run,
    ),
    row(
      "failed",
      {
        type: "command_execution",
        input: "vp build 'b  copy.ts'",
        exitCode: 1,
        output:
          "private-old-output\n" + "H".repeat(500) + "A".repeat(500) + "\nCompilation failed.\n",
      },
      "local",
      run,
    ),
    row(
      "subagent",
      {
        type: "subagent",
        subagentId: NodeId.make("agent"),
        origin: "app_owned",
        driver,
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: null,
        prompt: "Check the build\n" + "p".repeat(125) + "private-prompt-end",
        progress: "private-progress",
        result: "  Missing import located.  ",
      },
      "local",
      run,
    ),
    row("assistant", { ...assistant, text: proseWithCode }, "local", run),
    row(
      "error",
      {
        type: "error",
        failure: {
          class: "provider_error",
          code: "broken-build",
          message: "The build failed.",
          retryable: false,
        },
      },
      "local",
      run,
    ),
    row("next", { ...user, text: "Try again." }, "local", RunId.make("run-2")),
  ];
  const input = { ...transcript, items };
  const ai = formatCleanedThreadTranscript(input, {
    format: "ai",
    workspaceRoot: "/workspace/repo",
  });
  const human = formatCleanedThreadTranscript(input, {
    format: "human",
    workspaceRoot: "/workspace/repo",
  });

  for (const result of [ai, human]) {
    expect(result).toMatchObject({ includedItemCount: 12, omittedItemCount: 1 });
    expect(result.text).not.toMatch(/private-|base64|data:image/);
    expect(result.text).not.toContain("/workspace/repo");
    expect(result.text).toContain(code);
    expect(result.text).toContain("Compilation failed.");
    expect(result.text).toContain("Missing import located.");
    expect(result.text).toContain("The build failed.");
  }
  expect(ai.text).toContain(
    "# Fix the build\nUser:\nThe build broke.\n[fork boundary]\nUser:\n[from another thread]\nPlease fix it.\n[attached: screen.png, build.log]",
  );
  expect(ai.text).toContain(
    "Plan:\n1. patch\n2. test\nQ: Which mode?\nA: Debug\nFiles: a.ts, b  copy.ts\nCmd failed (exit 1): vp build 'b  copy.ts'; output: …",
  );
  expect(ai.text).toContain(`Assistant:\nHere is the fix.\n\n\n${code}`);
  expect(ai.text).not.toContain("H".repeat(20));
  expect(ai.text).not.toContain("A".repeat(400));
  expect(ai.text.length).toBeLessThan(human.text.length * 0.8);
  expect(human.text).toContain("*Updated 2026-03-08 (UTC)*\n\n## You");
  expect(human.text).toContain("---\n\n*Forked from parent thread*\n\n---");
  expect(human.text).toContain("*Attachments: `screen.png` (image), `build.log` (file, 42 B)*");
  expect(human.text).toContain("**Files changed**\n\n- `a.ts` (+2 / -1)\n- `b  copy.ts`");
  expect(human.text).toContain("### Proposed Plan");
  expect(human.text).toContain("> **Q:** Which mode?\n> \n> **A:** Debug");
  expect(human.text).toContain("H".repeat(20));
  expect(human.text).not.toContain("H".repeat(300));
  expect(human.text).toContain(proseWithCode);
  expect(human.text).toContain("\n\n---\n\n## You\n\nTry again.");
});

it("returns no title-only transcript for tool noise, sensitive payloads, and empty placeholders", () => {
  const items = [
    row("reasoning", { type: "reasoning", text: "private thought", streaming: false }),
    row("file-search", { type: "file_search", pattern: "private filename" }),
    row("web-search", { type: "web_search", patterns: ["private query"] }),
    row("dynamic-tool", {
      type: "dynamic_tool",
      toolName: "write",
      input: { kind: "write", path: "private path" },
      output: { error: "private error" },
    }),
    row("todo", { type: "todo_list", planId: PlanId.make("todo"), steps: [] }),
    row("checkpoint", {
      type: "checkpoint",
      checkpointId: CheckpointId.make("checkpoint"),
      scopeId: CheckpointScopeId.make("scope"),
      files: [],
    }),
    row("approval", {
      type: "approval_request",
      requestId: RuntimeRequestId.make("approval"),
      requestKind: "command",
      prompt: "private prompt",
    }),
    row("secret", {
      type: "secret_request",
      label: "Token",
      reason: "private instructions",
      secretStatus: "pending",
    }),
    row("notice", {
      type: "notification",
      source: { kind: "system" },
      outcome: "failed",
      summary: "private failure",
    }),
    row("command", {
      type: "command_execution",
      input: "private command",
      output: "private output",
    }),
    row("empty-user", { ...user, text: " \n " }),
    row("empty-assistant", { ...assistant, streaming: true, text: "" }),
    row("empty-plan", {
      type: "proposed_plan",
      planId: PlanId.make("empty-plan"),
      markdown: "\n",
      streaming: true,
    }),
    row("fork-without-history", fork, "synthetic"),
    row("unanswered", {
      type: "user_input_request",
      requestId: RuntimeRequestId.make("unanswered"),
      questions: [],
    }),
    row("unfinished", {
      type: "subagent",
      subagentId: NodeId.make("unfinished"),
      origin: "app_owned",
      driver,
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "internal prompt",
      progress: "internal progress",
      result: null,
    }),
    row("info", { type: "system_notice", level: "info", message: "private status" }),
    row("blank-warning", { type: "system_notice", level: "warning", message: " " }),
    row("empty-compaction", { type: "compaction", driver, summary: " " }),
  ];
  expect(formatCleanedThreadTranscript({ ...transcript, items }, { format: "human" })).toEqual({
    text: "",
    includedItemCount: 0,
    omittedItemCount: items.length,
  });
  expect(formatCleanedThreadTranscript({ ...transcript, items: [] }, { format: "ai" })).toEqual({
    text: "",
    includedItemCount: 0,
    omittedItemCount: 0,
  });
});

it("uses both source IDs for deduplication and keeps attachment-only messages and flagged failures", () => {
  const inherited = row("same-id", { ...user, text: "Parent message" }, "inherited");
  const items = [
    inherited,
    { ...inherited, position: 4, item: { ...inherited.item, title: "Conflicting copy" } },
    row("same-id", { ...assistant, text: "", attachments: [screenshot] }),
    row("flagged", {
      type: "command_execution",
      input: "vp build",
      exitCode: 0,
      outputIndicatesFailure: true,
      outputOmitted: true,
    }),
    row("warning", { type: "system_notice", level: "warning", message: "Check the logs." }),
    row("compaction", { type: "compaction", driver, summary: "Work before the retry." }),
  ];
  expect(
    formatCleanedThreadTranscript({ ...transcript, title: " \n ", items }, { format: "ai" }),
  ).toEqual({
    text: "User:\nParent message\nAssistant:\n[attached: screen.png]\nCmd failed (exit 0): vp build; output: (output omitted)\nWarning: Check the logs.\nCompaction: Work before the retry.",
    includedItemCount: 5,
    omittedItemCount: 1,
  });
});
