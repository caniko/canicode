#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";
import { threeDays } from "./ports.ts";
import { Commands, encodeJson, ensure, execute, parse, run } from "./runtime.ts";

interface Routine {
  title: string; status: string; assignee: { name: string }; triggers: { kind: string; enabled: boolean }[];
  project: { name: string; pausedAt?: string; archivedAt?: string; executionWorkspacePolicy: { enabled: boolean; defaultMode: string } };
}
interface Receipt { id: string; status: string; linkedIssueId: string }
export const review = Effect.fn("Upstream.review")(function* (now: number, routine: string, paperclip: string) {
  const today = DateTime.formatIsoDateUtc(DateTime.makeUnsafe(now));
  const elapsed = Date.parse(today) - Date.UTC(2026, 11, 14);
  if (elapsed < 0 || elapsed % threeDays) return;
  const call = <T>(...args: string[]) => run(paperclip, [...args, "--json"]).pipe(Effect.flatMap(parse<T>));
  const state = yield* call<Routine>("routine", "get", routine);
  const project = state.project;
  const policy = project.executionWorkspacePolicy;
  yield* ensure(state.title === "Canicode upstream review" && project.name === "canicode" && state.assignee.name === "Engineering lead" &&
    policy.enabled === true && policy.defaultMode === "isolated_workspace" && state.triggers.every((t) => t.kind !== "schedule" || t.enabled === false),
  "Unexpected Canicode review policy");
  if (state.status !== "active" || project.pausedAt || project.archivedAt) return;
  const settings = yield* call<{ enableIsolatedWorkspaces: boolean }>("instance", "settings:experimental");
  yield* ensure(settings.enableIsolatedWorkspaces === true, "Paperclip isolated workspaces are disabled");
  const payload = { source: "api", idempotencyKey: `canicode-upstream:${today}` };
  const { id, status, linkedIssueId } = yield* call<Receipt>("routine", "run", routine, "--payload-json", yield* encodeJson(payload));
  yield* ensure(["issue_created", "skipped", "completed"].includes(status), "Paperclip rejected the review run");
  yield* Console.log(yield* encodeJson({ id, status, linkedIssueId }));
});
const command = Command.make("canicode-upstream-review", {
  routine: Flag.String("routine"), paperclip: Flag.String("paperclip").pipe(Flag.withDefault("paperclip")),
}, ({ routine, paperclip }) => Clock.currentTimeMillis.pipe(Effect.flatMap((now) => review(now, routine, paperclip))));
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provideService(Commands, { run: execute }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
