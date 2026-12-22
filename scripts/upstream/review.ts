#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import { Command, Flag } from "effect/cli";
import { Commands, encodeJson, ensure, execute, parse, run } from "./runtime.ts";

interface Routine {
  title: string;
  status: string;
  assignee: { name: string };
  triggers: { kind: string; enabled: boolean }[];
  project: {
    name: string;
    pausedAt?: string;
    archivedAt?: string;
    executionWorkspacePolicy: { enabled: boolean; defaultMode: string };
  };
}
export const review = Effect.fn("Upstream.review")(function* (routine: string, paperclip: string) {
  const call = <T>(...args: string[]) =>
    run(paperclip, [...args, "--json"]).pipe(Effect.flatMap(parse<T>));
  const state = yield* call<Routine>("routine", "get", routine);
  const project = state.project;
  const policy = project.executionWorkspacePolicy;
  yield* ensure(
    state.title === "Canicode upstream review" &&
      project.name === "canicode" &&
      state.assignee.name === "Engineering lead" &&
      policy.enabled === true &&
      policy.defaultMode === "isolated_workspace" &&
      state.triggers.every((t) => t.kind !== "schedule" || t.enabled === false),
    "Unexpected Canicode review policy",
  );
  yield* ensure(
    state.status === "active" && !project.pausedAt && !project.archivedAt,
    "Canicode review paused",
  );
  const settings = yield* call<{ enableIsolatedWorkspaces: boolean }>(
    "instance",
    "settings:experimental",
  );
  yield* ensure(
    settings.enableIsolatedWorkspaces === true,
    "Paperclip isolated workspaces are disabled",
  );
  yield* Console.log(yield* encodeJson({ routine, isolated: true, status: state.status }));
});
const command = Command.make(
  "canicode-upstream-review",
  {
    routine: Flag.String("routine"),
    paperclip: Flag.String("paperclip").pipe(Flag.withDefault("paperclip")),
  },
  ({ routine, paperclip }) => review(routine, paperclip),
);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provideService(Commands, { run: execute }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
