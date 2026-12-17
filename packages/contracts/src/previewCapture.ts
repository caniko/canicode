import * as Schema from "effect/Schema";
import { PreviewAnnotationElementTargetSchema } from "./ipc.ts";
import {
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
} from "./previewAutomation.ts";

export const PreviewStreamTool = Schema.Union([
  Schema.Struct({ type: Schema.Literal("inspect"), x: Schema.Finite, y: Schema.Finite }),
  Schema.Struct({
    type: Schema.Literal("find"),
    text: Schema.String.check(Schema.isMaxLength(256)),
    forward: Schema.Boolean,
    newSession: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("diagnostics") }),
  Schema.Struct({ type: Schema.Literal("keyVisibility") }),
]);
export type PreviewStreamTool = typeof PreviewStreamTool.Type;

export const PreviewStreamToolResult = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("inspect"),
    target: Schema.NullOr(PreviewAnnotationElementTargetSchema),
  }),
  Schema.Struct({ type: Schema.Literal("find"), active: Schema.Int, matches: Schema.Int }),
  Schema.Struct({ type: Schema.Literal("keyVisibility"), allowed: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("diagnostics"),
    consoleEntries: Schema.Array(PreviewAutomationConsoleEntry),
    networkEntries: Schema.Array(PreviewAutomationNetworkEntry),
  }),
]);
export type PreviewStreamToolResult = typeof PreviewStreamToolResult.Type;

/** A plain encoded failure crosses IPC and contextBridge without an arbitrary Error or stack. */
export class PreviewCaptureFailure extends Schema.TaggedError<PreviewCaptureFailure>()(
  "PreviewCaptureFailure",
  {
    reason: Schema.Literals([
      "renderer-unavailable",
      "capture-unavailable",
      "capture-timeout",
      "recording-conflict",
      "capture-failed",
    ]),
    stage: Schema.Literals(["screenshot", "capture-page", "recording-start"]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "renderer-unavailable":
        return "The preview renderer is unavailable. Reopen the preview tab before retrying.";
      case "capture-unavailable":
        return "The preview capture surface is unavailable. Present the target tab and check that the preview host is unlocked, its display is on and its window is restored before retrying.";
      case "capture-timeout":
        return `Preview capture timed out during ${this.stage}. Check the preview host's lock, display and window state before retrying.`;
      case "recording-conflict":
        return "A recording capture is already starting, stopping or active. Wait for it to settle, or stop the active recording before retrying.";
      case "capture-failed":
        return `Preview capture failed during ${this.stage}. Check the preview host and target tab before retrying.`;
    }
  }
}

export type PreviewCaptureFailureEncoded = Schema.Codec.Encoded<typeof PreviewCaptureFailure>;
