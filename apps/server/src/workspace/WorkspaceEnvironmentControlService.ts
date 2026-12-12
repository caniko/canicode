import {
  WorkspaceEnvironmentApprovalError,
  type WorkspaceEnvironmentApproveInput,
  type WorkspaceEnvironmentGetStatusInput,
  type WorkspaceEnvironmentReloadInput,
  WorkspaceEnvironmentReviewError,
  type WorkspaceEnvironmentSnapshot,
} from "@t3tools/contracts";
import * as WorkspaceEnvironment from "@t3tools/provider-core/server/workspaceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makeThreadWorkspaceResolver } from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

export class WorkspaceEnvironmentControlService extends Context.Service<
  WorkspaceEnvironmentControlService,
  {
    readonly getStatus: (
      input: WorkspaceEnvironmentGetStatusInput,
    ) => Effect.Effect<WorkspaceEnvironmentSnapshot, WorkspaceEnvironmentReviewError>;
    readonly reload: (
      input: WorkspaceEnvironmentReloadInput,
    ) => Effect.Effect<WorkspaceEnvironmentSnapshot>;
    readonly approve: (
      input: WorkspaceEnvironmentApproveInput,
    ) => Effect.Effect<WorkspaceEnvironmentSnapshot, WorkspaceEnvironmentApprovalError>;
  }
>()("t3/workspace/WorkspaceEnvironmentControlService") {}

const make = Effect.gen(function* () {
  const resolver = yield* WorkspaceEnvironment.WorkspaceEnvironmentService;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostEnvironment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const resolveThreadWorkspace = yield* makeThreadWorkspaceResolver;
  const baseline = () =>
    WorkspaceEnvironment.workspaceBaselineFingerprint(hostEnvironment, platform === "win32");

  const resolveTarget = Effect.fn("WorkspaceEnvironmentControlService.resolveTarget")(function* (
    input: WorkspaceEnvironmentReloadInput,
  ) {
    if (input.threadId === undefined) return { cwd: input.cwd, providerRoot: input.providerRoot };
    const thread = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread === null || thread.deletedAt !== null) return undefined;
    return yield* resolveThreadWorkspace(thread).pipe(Effect.orElseSucceed(() => undefined));
  });

  const isDirectory = (path: string) =>
    path.trim() === "" || path.includes("\0")
      ? Effect.succeed(false)
      : fileSystem.stat(path).pipe(
          Effect.match({
            onFailure: () => false,
            onSuccess: (info) => info.type === "Directory",
          }),
        );
  const hasDirectories = Effect.fn("WorkspaceEnvironmentControlService.hasDirectories")(function* ({
    cwd,
    providerRoot,
  }: {
    readonly cwd: string;
    readonly providerRoot: string | undefined;
  }) {
    if (!(yield* isDirectory(cwd))) return false;
    return providerRoot === undefined || providerRoot === cwd || (yield* isDirectory(providerRoot));
  });

  const getStatus = Effect.fn("WorkspaceEnvironmentControlService.getStatus")(function* (
    input: WorkspaceEnvironmentGetStatusInput,
  ) {
    const target = yield* resolveTarget(input);
    if (target === undefined || !(yield* hasDirectories(target))) {
      return yield* new WorkspaceEnvironmentReviewError();
    }
    return yield* resolver.inspect({
      cwd: target.cwd,
      providerRoot: target.providerRoot,
      includeReview: input.includeReview === true,
      baselineGeneration: baseline(),
    });
  });

  const reload = Effect.fn("WorkspaceEnvironmentControlService.reload")(function* (
    input: WorkspaceEnvironmentReloadInput,
  ) {
    const target = yield* resolveTarget(input);
    if (target === undefined || !(yield* hasDirectories(target))) {
      // Reload's wire contract reports environment failures as snapshots, not RPC errors.
      return {
        cwd: target?.cwd ?? input.cwd,
        canonicalCwd: target?.cwd ?? input.cwd,
        ...(target?.providerRoot === undefined ? {} : { providerRoot: target.providerRoot }),
        status: "error" as const,
        reason: "The workspace directory or provider root is invalid.",
        canApprove: false,
      };
    }
    return yield* resolver.reload({
      cwd: target.cwd,
      providerRoot: target.providerRoot,
      baselineGeneration: baseline(),
    });
  });

  const approve = Effect.fn("WorkspaceEnvironmentControlService.approve")(function* (
    input: WorkspaceEnvironmentApproveInput,
  ) {
    const target = yield* resolveTarget(input);
    if (target === undefined || !(yield* hasDirectories(target))) {
      return yield* new WorkspaceEnvironmentApprovalError({ reason: "changed" });
    }
    return yield* resolver.approve({
      cwd: target.cwd,
      providerRoot: target.providerRoot,
      expectedRcPath: input.expectedRcPath,
      expectedRcRevision: input.expectedRcRevision,
      baselineGeneration: baseline(),
    });
  });

  return WorkspaceEnvironmentControlService.of({ getStatus, reload, approve });
});

export const layer = Layer.effect(WorkspaceEnvironmentControlService, make);
