import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as WorkspaceEnvironment from "@t3tools/provider-core/server/workspaceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as BackgroundTasks from "../background/BackgroundTaskTracker.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import * as WorkspaceFolders from "./WorkspaceFolders.ts";
import * as WorkspaceEnvironmentControlService from "./WorkspaceEnvironmentControlService.ts";

const methods = [
  WS_METHODS.workspaceEnvironmentGetStatus,
  WS_METHODS.workspaceEnvironmentReload,
  WS_METHODS.workspaceEnvironmentApprove,
  WS_METHODS.subscribeBackgroundTasks,
  WS_METHODS.backgroundTaskCancel,
] as const;
const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      method,
    ): method is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof methods)[number]
    > => !(methods as ReadonlyArray<string>).includes(method),
  ),
);

it.effect("requires execution scope and refuses to allow an .envrc edited after review", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const cwd = path.join(root, "task", "tracked-api");
    const repositoryPath = path.join(root, "tracked-api");
    yield* fs.makeDirectory(cwd, { recursive: true });
    yield* fs.makeDirectory(repositoryPath);
    const projectId = ProjectId.make("workspace-env-project");
    const threadId = ThreadId.make("workspace-env-thread");
    const projectStore = Layer.mock(ProjectStore.ProjectStoreV2)({
      get: () =>
        Effect.succeedSome({
          projectId,
          title: "Workspace environment",
          workspaceRoot: root,
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          hasCustomTitle: false,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          trackedFolders: [],
          pinnedAt: null,
          archivedAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          deletedAt: null,
        }),
    });
    const threadLookup = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.succeed(
          id === threadId
            ? ({ id, projectId, worktreePath: cwd, deletedAt: null } as OrchestrationV2ThreadShell)
            : null,
        ),
    });
    const folderLookup = WorkspaceFolders.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          projectStore,
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(TaskFolderStore.TaskFolderStore)({
            findContaining: () =>
              Effect.succeed({
                root: path.join(root, "task"),
                anchor: root,
                projectId,
                projectRoot: root,
                projectPath: path.join(root, "task"),
                projectIsWorktree: false,
                repositories: [{ name: "tracked-api", repositoryPath, worktreePath: cwd }],
              }),
          }),
        ),
      ),
    );
    const threadedInput = { threadId, cwd: root, providerRoot: root };
    const rcPath = path.join(cwd, ".envrc");
    yield* fs.writeFileString(rcPath, "export API_TOKEN=review-secret\n");
    let allowed = false;
    let mtimeMs = 0;
    const hostEnvironment = { T3_ACP_MCP_TOKEN: "bridge-secret" };
    const tasks = yield* BackgroundTasks.BackgroundTaskTracker;
    const started = Promise.withResolvers<void>();
    let holdExport = false;
    const service =
      yield* WorkspaceEnvironmentControlService.WorkspaceEnvironmentControlService.pipe(
        Effect.provide(
          WorkspaceEnvironmentControlService.layer.pipe(
            Layer.provide(
              WorkspaceEnvironment.layerWorkspaceEnvironment({
                beginTask: tasks.begin,
                hostEnvironment,
                promotionActive: async () => false,
                runDirenv: async ([operation], { env, signal }) => {
                  if (operation === "allow") {
                    expect(env).not.toHaveProperty("T3_ACP_MCP_TOKEN");
                    allowed = true;
                    return "";
                  }
                  if (operation === "status") {
                    return JSON.stringify({
                      state: {
                        foundRC: { path: rcPath, allowed: allowed ? 0 : 1 },
                        loadedRC: null,
                      },
                    });
                  }
                  if (holdExport && signal) {
                    started.resolve();
                    const stopped = Promise.withResolvers<void>();
                    signal.addEventListener("abort", () => stopped.resolve(), { once: true });
                    await stopped.promise;
                  }
                  return JSON.stringify({
                    API_TOKEN: "env-secret",
                    DIRENV_FILE: rcPath,
                    DIRENV_WATCHES: NodeZlib.deflateSync(
                      JSON.stringify([
                        { path: rcPath, exists: true, modtime: Math.floor(mtimeMs / 1000) },
                      ]),
                    ).toString("base64url"),
                  });
                },
              }),
            ),
            Layer.provide(Layer.succeed(HostProcess.Environment, hostEnvironment)),
            Layer.provide(Layer.mergeAll(projectStore, threadLookup, folderLookup)),
          ),
        ),
      );
    const handlers = group.toLayer({
      [WS_METHODS.workspaceEnvironmentGetStatus]: service.getStatus,
      [WS_METHODS.workspaceEnvironmentReload]: service.reload,
      [WS_METHODS.workspaceEnvironmentApprove]: service.approve,
      [WS_METHODS.subscribeBackgroundTasks]: () => tasks.stream,
      [WS_METHODS.backgroundTaskCancel]: tasks.cancel,
    });
    const client = (scopes: readonly AuthEnvironmentScope[]) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
      );
    const noScopes = yield* client([]);
    expect(
      yield* noScopes[WS_METHODS.workspaceEnvironmentGetStatus]({ cwd }).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthFilesystemReadScope,
    });

    const reader = yield* client([AuthFilesystemReadScope]);
    const reviewed = yield* reader[WS_METHODS.workspaceEnvironmentGetStatus]({
      cwd,
      includeReview: true,
    });
    expect(reviewed).toMatchObject({ status: "not-allowed", canApprove: true });
    if (reviewed.review === undefined) return yield* Effect.die("Expected a review");
    expect(reviewed.review.rcPreview).not.toContain("review-secret");
    const approval = {
      cwd,
      expectedRcPath: reviewed.review.rcPath,
      expectedRcRevision: reviewed.review.rcRevision,
    };
    expect(
      yield* reader[WS_METHODS.workspaceEnvironmentReload]({ cwd }).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthTerminalOperateScope,
    });
    expect(
      yield* reader[WS_METHODS.workspaceEnvironmentApprove](approval).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthTerminalOperateScope,
    });
    expect(allowed).toBe(false);

    const operator = yield* client([AuthFilesystemReadScope, AuthTerminalOperateScope]);
    yield* fs.writeFileString(rcPath, "export API_TOKEN=updated-secret\n");
    mtimeMs = Option.getOrThrow((yield* fs.stat(rcPath)).mtime).getTime();
    expect(
      yield* operator[WS_METHODS.workspaceEnvironmentApprove](approval).pipe(Effect.flip),
    ).toMatchObject({ _tag: "WorkspaceEnvironmentApprovalError", reason: "changed" });
    expect(allowed).toBe(false);
    expect(yield* operator[WS_METHODS.workspaceEnvironmentReload](threadedInput)).toMatchObject({
      cwd,
      providerRoot: repositoryPath,
      status: "error",
      reason: "Workspace environment borrowing could not be verified",
    });
    const updated = yield* operator[WS_METHODS.workspaceEnvironmentGetStatus]({
      ...threadedInput,
      includeReview: true,
    });
    expect(updated).toMatchObject({ cwd, providerRoot: repositoryPath, status: "not-allowed" });
    if (updated.review === undefined) return yield* Effect.die("Expected an updated review");
    const approved = yield* operator[WS_METHODS.workspaceEnvironmentApprove]({
      ...approval,
      ...threadedInput,
      expectedRcRevision: updated.review.rcRevision,
    });
    expect(approved).toMatchObject({
      cwd,
      providerRoot: repositoryPath,
      status: "ready",
      source: "approved-local",
      canApprove: false,
    });
    expect(approved).not.toHaveProperty("delta");
    expect(JSON.stringify(approved)).not.toContain("env-secret");

    holdExport = true;
    const pending = yield* operator[WS_METHODS.workspaceEnvironmentReload](threadedInput).pipe(
      Effect.forkChild,
    );
    yield* Effect.promise(() => started.promise);
    const other = yield* client([AuthTerminalOperateScope]);
    const snapshot = () =>
      other[WS_METHODS.subscribeBackgroundTasks]({}).pipe(
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    const rows = yield* snapshot();
    expect(rows.filter((row) => row.status === "running")).toMatchObject([
      { work: { operation: "reload", cwd } },
    ]);
    expect(JSON.stringify(rows)).not.toContain("secret");
    const { taskId } = rows[0]!;
    expect(
      yield* reader[WS_METHODS.backgroundTaskCancel]({ taskId }).pipe(Effect.flip),
    ).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
    expect(yield* other[WS_METHODS.backgroundTaskCancel]({ taskId })).toEqual({ applied: true });
    expect(yield* Fiber.join(pending)).toMatchObject({ cancelled: true });
    expect((yield* snapshot())[0]).toMatchObject({ taskId, status: "cancelled" });
    expect(yield* other[WS_METHODS.backgroundTaskCancel]({ taskId })).toEqual({ applied: false });
    holdExport = false;
    expect(yield* operator[WS_METHODS.workspaceEnvironmentReload](threadedInput)).toMatchObject({
      status: "ready",
    });

    const missingThread = { ...threadedInput, threadId: ThreadId.make("unknown"), cwd };
    expect(
      yield* operator[WS_METHODS.workspaceEnvironmentGetStatus](missingThread).pipe(Effect.flip),
    ).toMatchObject({ _tag: "WorkspaceEnvironmentReviewError" });
    expect(yield* operator[WS_METHODS.workspaceEnvironmentReload](missingThread)).toMatchObject({
      status: "error",
      canApprove: false,
    });
    expect(
      yield* operator[WS_METHODS.workspaceEnvironmentApprove]({
        ...approval,
        ...missingThread,
      }).pipe(Effect.flip),
    ).toMatchObject({ _tag: "WorkspaceEnvironmentApprovalError" });
    const invalid = { cwd, providerRoot: rcPath };
    expect(
      yield* operator[WS_METHODS.workspaceEnvironmentGetStatus](invalid).pipe(Effect.flip),
    ).toMatchObject({ _tag: "WorkspaceEnvironmentReviewError" });
    expect(yield* operator[WS_METHODS.workspaceEnvironmentReload](invalid)).toMatchObject({
      status: "error",
      canApprove: false,
    });
    expect(
      yield* operator[WS_METHODS.workspaceEnvironmentApprove]({ ...approval, ...invalid }).pipe(
        Effect.flip,
      ),
    ).toMatchObject({ _tag: "WorkspaceEnvironmentApprovalError" });
  }).pipe(Effect.provide(Layer.merge(BackgroundTasks.layer, NodeServices.layer))),
);
