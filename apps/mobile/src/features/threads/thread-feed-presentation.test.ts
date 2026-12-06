import {
  buildThreadFeed,
  createThreadFeedCache,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { presentMobileThreadFeed } from "./thread-feed-presentation";

it("expands a settled command in chronological order despite Zen mode and restores Zen on exit", () => {
  const threadId = ThreadId.make("thread");
  const runId = RunId.make("run");
  const at = "2026-06-20T00:00:01.000Z";
  const time = DateTime.makeUnsafe(at);
  const base = {
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    status: "completed",
    title: null,
    startedAt: time,
    completedAt: time,
    updatedAt: time,
  } as const;
  const items = [
    {
      ...base,
      id: TurnItemId.make("start"),
      ordinal: 0,
      type: "user_message",
      messageId: MessageId.make("start"),
      createdBy: "user",
      creationSource: "mobile",
      inputIntent: "turn_start",
      text: "Run the check",
      attachments: [],
    },
    {
      ...base,
      id: TurnItemId.make("check"),
      ordinal: 1,
      type: "command_execution",
      input: "vp check",
      output: "ok",
      exitCode: 0,
    },
    {
      ...base,
      id: TurnItemId.make("reply"),
      ordinal: 2,
      type: "assistant_message",
      messageId: MessageId.make("reply"),
      text: "Done",
      streaming: false,
    },
  ] satisfies ReadonlyArray<OrchestrationV2TurnItem>;
  const feed = buildThreadFeed(
    items.map((item, position) => ({
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    })),
  );
  const run = { runId, status: "completed" as const, startedAt: at, completedAt: at };
  const compact = createThreadFeedCache();
  const transcript = createThreadFeedCache();
  const visible = (cache?: typeof transcript) =>
    presentMobileThreadFeed(cache, feed, run, new Set(), new Set(), null, false, compact, {
      toolCallVisibility: "zen",
      revealedMessageId: null,
    }).flatMap<string>((entry) =>
      entry.type === "activity-group"
        ? entry.activities.map((activity) => activity.projectedItem.item.id)
        : entry.type === "message"
          ? [entry.message.id]
          : [],
    );
  expect(visible()).toEqual(["start", "reply"]);
  expect(visible(transcript)).toEqual(["start", "check", "reply"]);
  expect(visible()).toEqual(["start", "reply"]);
});
