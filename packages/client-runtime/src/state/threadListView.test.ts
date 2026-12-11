import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { paperclipNeedsAttention, presentThreadShell, threadInListView } from "./models.ts";
import { v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const shell = (overrides: Partial<typeof v2ThreadShell> = {}) =>
  presentThreadShell(EnvironmentId.make("local"), { ...v2ThreadShell, ...overrides });

describe("thread list views", () => {
  it("only separates the exact top-level Paperclip tag; All includes every thread", () => {
    const ordinary = shell();
    const paperclip = shell({ tags: ["paperclip"] });
    const differentlyTagged = shell({ tags: ["Paperclip", "paperclip-extra"] });
    const sourceOnly = { ...paperclip, tags: undefined };
    const threads = [ordinary, paperclip, differentlyTagged, sourceOnly];

    expect(threads.filter((thread) => threadInListView(thread, "threads"))).toEqual([
      ordinary,
      differentlyTagged,
      sourceOnly,
    ]);
    expect(threads.filter((thread) => threadInListView(thread, "paperclip"))).toEqual([paperclip]);
    expect(threads.filter((thread) => threadInListView(thread, "all"))).toEqual(threads);
  });

  it("counts approvals, user input and subagent requests only on non-archived Paperclip threads", () => {
    const tagged = shell({ tags: ["paperclip"] });
    const archived = shell({ tags: ["paperclip"], archivedAt: v2Now });
    expect(paperclipNeedsAttention(tagged)).toBe(false);
    expect(paperclipNeedsAttention({ ...tagged, hasPendingApprovals: true })).toBe(true);
    expect(paperclipNeedsAttention({ ...tagged, hasPendingUserInput: true })).toBe(true);
    expect(paperclipNeedsAttention({ ...tagged, pendingSubagentRequest: "approval" })).toBe(true);
    expect(paperclipNeedsAttention({ ...archived, hasPendingApprovals: true })).toBe(false);
    expect(paperclipNeedsAttention({ ...shell(), hasPendingUserInput: true })).toBe(false);
  });
});
