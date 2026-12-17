import { requestGuarded, runStreamGuarded } from "../rpc/client.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { RpcSession } from "../rpc/session.ts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  ThreadId,
  EnvironmentId,
  ScheduledTaskId,
  WorkspaceEnvironmentReviewError,
  WS_METHODS,
  type AuthSessionState,
  type PeerLinkSummary,
  type TerminalRestartInput,
  type TerminalSessionSnapshot,
  type WorkspaceEnvironmentGetStatusInput,
  type WorkspaceEnvironmentSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import { createPeerLinkEnvironmentAtoms } from "./peerLinks.ts";
import { createTerminalEnvironmentAtoms } from "./terminal.ts";
import { createWorkspaceEnvironmentAtoms } from "./workspaceEnvironment.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);
const env = EnvironmentId.make("target");
const other = EnvironmentId.make("other");
const grant = (allowed: boolean): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: allowed ? [AuthOrchestrationOperateScope] : [],
  permissions: allowed ? [AuthOrchestrationOperateScope] : [],
});
const runtime = Atom.runtime(
  Layer.succeed(EnvironmentRegistry, {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
  } as unknown as EnvironmentRegistry["Service"]),
);
const permissions = createCommandPermissions(runtime, WS_METHODS.scheduledTasksDelete);
const setup = Effect.gen(function* () {
  const registry = AtomRegistry.make();
  registry.mount(sessions(env));
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return registry;
});

describe("command permissions", () => {
  it.effect("gates workspace environment commands and refreshes only their checkout", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const input = {
        cwd: "/repo",
        providerRoot: "/provider",
        threadId: ThreadId.make("workspace-thread"),
      };
      const target = { environmentId: env, input };
      const pendingRead = yield* Deferred.make<WorkspaceEnvironmentSnapshot>();
      const readStarted = yield* Deferred.make<void>();
      const reloadStarted = yield* Deferred.make<void>();
      const finishReload = yield* Deferred.make<void>();
      const snapshot = {
        cwd: input.cwd,
        providerRoot: input.providerRoot,
        canonicalCwd: "/repo",
        status: "not-allowed",
        canApprove: true,
      } as const;
      const reloaded = { ...snapshot, resolvedAtMs: 42 };
      const approved = { ...snapshot, status: "ready", canApprove: false } as const;
      const client = {
        [WS_METHODS.workspaceEnvironmentGetStatus]: ({
          includeReview,
        }: WorkspaceEnvironmentGetStatusInput) =>
          includeReview
            ? Effect.fail(new WorkspaceEnvironmentReviewError())
            : Deferred.succeed(readStarted, undefined).pipe(
                Effect.andThen(Deferred.await(pendingRead)),
              ),
        [WS_METHODS.workspaceEnvironmentReload]: () =>
          Deferred.succeed(reloadStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishReload)),
            Effect.as(reloaded),
          ),
        [WS_METHODS.workspaceEnvironmentApprove]: () => Effect.succeed(approved),
        [WS_METHODS.terminalRestart]: (input: TerminalRestartInput) =>
          Effect.succeed({
            threadId: input.threadId,
            terminalId: input.terminalId ?? "term-1",
            cwd: "/repo",
            worktreePath: null,
            status: "running",
            pid: 456,
            history: "",
            exitCode: null,
            exitSignal: null,
            label: "Terminal",
            updatedAt: "2026-04-01T00:00:00.000Z",
          } satisfies TerminalSessionSnapshot),
      };
      const supervisor = {
        target: new BearerConnectionTarget({
          environmentId: env,
          label: "Test",
          connectionId: "test",
        }),
        session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
      } as EnvironmentSupervisor["Service"];
      const workspaceRuntime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry, {
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        } as EnvironmentRegistry["Service"]),
      );
      const atoms = createWorkspaceEnvironmentAtoms(workspaceRuntime);
      const { restart } = createTerminalEnvironmentAtoms(workspaceRuntime);
      const restartTarget = {
        environmentId: env,
        input: { threadId: input.threadId, expectedPid: 123 },
      };
      const {
        getWorkspaceEnvironmentStatusCommand: getStatus,
        reloadWorkspaceEnvironmentCommand: reload,
        approveWorkspaceEnvironmentCommand: approve,
      } = atoms;
      const status = atoms.statusAtom(target);
      const approveTarget = {
        ...target,
        input: { ...input, expectedRcPath: "/repo/.envrc", expectedRcRevision: "a".repeat(64) },
      };
      const grantOnly = (scope: typeof AuthFilesystemReadScope | typeof AuthTerminalOperateScope) =>
        registry.set(
          sessions(env),
          AsyncResult.success({
            ...grant(false),
            scopes: [scope],
            permissions: [scope],
          }),
        );

      grantOnly(AuthFilesystemReadScope);
      expect(registry.get(getStatus.permissionAtom(env))).toBe(true);
      expect(registry.get(reload.permissionAtom(env))).toBe(false);
      expect(registry.get(approve.permissionAtom(env))).toBe(false);
      expect(registry.get(restart.permissionAtom(env))).toBe(false);
      expect((yield* restart.run(registry, restartTarget).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      expect((yield* reload.run(registry, target).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      expect((yield* approve.run(registry, approveTarget).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );

      const read = yield* getStatus.run(registry, target).pipe(Effect.forkChild);
      yield* Deferred.await(readStarted);
      expect(registry.get(status)).toEqual({ snapshot: null, loading: true, error: null });
      yield* Deferred.succeed(pendingRead, snapshot);
      yield* Fiber.join(read);
      expect(registry.get(status)).toEqual({ snapshot, loading: false, error: null });
      yield* getStatus
        .run(registry, { ...target, input: { ...input, includeReview: true } })
        .pipe(Effect.flip);
      expect(registry.get(status)).toMatchObject({ snapshot, loading: false });
      expect(Cause.squash(registry.get(status).error!)).toBeInstanceOf(
        WorkspaceEnvironmentReviewError,
      );

      grantOnly(AuthTerminalOperateScope);
      expect(registry.get(getStatus.permissionAtom(env))).toBe(false);
      expect(registry.get(reload.permissionAtom(env))).toBe(true);
      expect(registry.get(approve.permissionAtom(env))).toBe(true);
      expect(registry.get(restart.permissionAtom(env))).toBe(true);
      expect(yield* restart.run(registry, restartTarget)).toMatchObject({
        status: "running",
        pid: 456,
      });
      expect((yield* getStatus.run(registry, target).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      const updating = yield* reload.run(registry, target).pipe(Effect.forkChild);
      yield* Deferred.await(reloadStarted);
      grantOnly(AuthFilesystemReadScope);
      expect(yield* getStatus.run(registry, target)).toEqual(snapshot);
      expect(registry.get(status).loading).toBe(false);
      grantOnly(AuthTerminalOperateScope);
      yield* Deferred.succeed(finishReload, undefined);
      yield* Fiber.join(updating);
      expect(registry.get(status)).toEqual({ snapshot: reloaded, loading: false, error: null });
      yield* approve.run(registry, approveTarget);
      expect(registry.get(status).snapshot).toEqual(approved);
      for (const unrelated of [
        { environmentId: other, input },
        { environmentId: env, input: { ...input, cwd: "/other" } },
        { environmentId: env, input: { cwd: input.cwd } },
        { environmentId: env, input: { ...input, threadId: ThreadId.make("other-thread") } },
        { environmentId: env, input: { cwd: input.cwd, providerRoot: input.providerRoot } },
      ]) {
        expect(registry.get(atoms.statusAtom(unrelated)).snapshot).toBeNull();
      }
    }),
  );

  it.effect("requires the destination read grant to refresh providers", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const refresh = createCommandPermissions(runtime, WS_METHODS.serverRefreshProviders);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(refresh.permissionAtom(env))).toBe(false);
      expect((yield* refresh.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(false),
          scopes: [AuthOrchestrationReadScope],
          permissions: [AuthOrchestrationReadScope],
        }),
      );
      expect(registry.get(refresh.permissionAtom(env))).toBe(true);
      yield* refresh.authorize(registry, env);
      registry.set(sessions(other), AsyncResult.success(grant(false)));
      expect(registry.get(refresh.permissionAtom(other))).toBe(false);
      expect((yield* refresh.authorize(registry, other).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      registry.set(sessions(env), AsyncResult.success(grant(false)));
      expect(registry.get(refresh.permissionAtom(env))).toBe(false);
      expect((yield* refresh.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
    }),
  );

  it.effect.each([
    { method: WS_METHODS.serverReclaimDatabaseSpace, scope: AuthEnvironmentMaintainScope },
    { method: WS_METHODS.providerMcpSignInStart, scope: AuthProvidersManageScope },
    { method: WS_METHODS.clientSettingsUpdate, scope: AuthSettingsWriteScope },
    { method: WS_METHODS.ompLoginStart, scope: AuthProvidersManageScope },
    { method: WS_METHODS.serverSetAcpRegistryExtensionSource, scope: AuthProvidersManageScope },
    { method: WS_METHODS.webPushSubscribe, scope: AuthOrchestrationReadScope },
  ])("requires the destination $scope grant for $method", ({ method, scope }) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const command = createCommandPermissions(runtime, method);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(command.permissionAtom(env))).toBe(false);
      expect((yield* command.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
        "EnvironmentAuthorizationError",
      );
      registry.set(
        sessions(env),
        AsyncResult.success({ ...grant(true), scopes: [scope], permissions: [scope] }),
      );
      expect(registry.get(command.permissionAtom(env))).toBe(true);
      yield* command.authorize(registry, env);
      registry.set(sessions(other), AsyncResult.success(grant(false)));
      expect(registry.get(command.permissionAtom(other))).toBe(false);
    }),
  );

  it.effect.each([
    {
      method: WS_METHODS.autopilotReview,
      scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
    },
    {
      method: WS_METHODS.autopilotReviewSubscribe,
      scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
    },
    {
      method: WS_METHODS.serverCheckSecretSource,
      scopes: [AuthSettingsWriteScope, AuthProvidersManageScope],
    },
  ])("requires every destination grant in $scopes for $method", ({ method, scopes }) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const check = createCommandPermissions(runtime, method);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(check.permissionAtom(env))).toBe(false);
      const hold = (held: readonly (typeof scopes)[number][]) =>
        registry.set(
          sessions(env),
          AsyncResult.success({ ...grant(false), scopes: held, permissions: held }),
        );
      for (const missing of scopes) {
        hold(scopes.filter((scope) => scope !== missing));
        expect(registry.get(check.permissionAtom(env))).toBe(false);
      }
      hold(scopes);
      expect(registry.get(check.permissionAtom(env))).toBe(true);
      yield* check.authorize(registry, env);
    }),
  );

  it.effect.each([
    WS_METHODS.scheduledTasksDelete,
    WS_METHODS.autopilotStart,
    WS_METHODS.autopilotControl,
  ])("uses the target grant for both availability and execution of %s", (method) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const permissions = createCommandPermissions(runtime, method);
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(permissions.permissionAtom(env))).toBe(true);
      expect(permissions.permissionAtom(env)).toBe(permissions.permissionAtom(env));
      yield* permissions.authorize(registry, env);
      registry.set(sessions(other), AsyncResult.success(grant(false)));
      expect(registry.get(permissions.permissionAtom(other))).toBe(false);
      const denied = yield* permissions.authorize(registry, other).pipe(Effect.flip);
      expect(denied._tag).toBe("EnvironmentAuthorizationError");
    }),
  );
  it.effect("saving workflow definitions takes more than operating threads", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const saving = createCommandPermissions(runtime, WS_METHODS.workflowsSaveDefinition);
      // The server runs that file, so the grant that answers a question does not cover it.
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      expect(registry.get(saving.permissionAtom(env))).toBe(false);
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(true),
          scopes: [AuthTerminalOperateScope],
          permissions: [AuthTerminalOperateScope],
        }),
      );
      expect(registry.get(saving.permissionAtom(env))).toBe(true);
    }),
  );
  it.effect("waits for an initial grant", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const fiber = yield* permissions.authorize(registry, env).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      yield* Fiber.join(fiber);
    }),
  );
  it.effect(
    "denies failed and unauthenticated sessions, but accepts a cached refreshing grant",
    () =>
      Effect.gen(function* () {
        const registry = yield* setup;
        registry.set(sessions(env), AsyncResult.failure(Cause.fail("offline")));
        expect((yield* permissions.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        registry.set(sessions(env), AsyncResult.success({ ...grant(true), authenticated: false }));
        expect((yield* permissions.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
          "EnvironmentAuthorizationError",
        );
        registry.set(sessions(env), AsyncResult.waiting(AsyncResult.success(grant(true))));
        yield* permissions.authorize(registry, env);
      }),
  );
});

it.effect(
  "requires source control alone for git, and both grants when attaching a worktree to a thread",
  () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      registry.set(sessions(env), AsyncResult.success(grant(true)));
      const git = createCommandPermissions(runtime, WS_METHODS.vcsInit);
      expect((yield* git.authorize(registry, env).pipe(Effect.flip)).requiredPermission).toBe(
        AuthSourceControlWriteScope,
      );
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(false),
          scopes: [AuthSourceControlWriteScope],
          permissions: [AuthSourceControlWriteScope],
        }),
      );
      yield* git.authorize(registry, env);
      const prepare = createCommandPermissions(runtime, WS_METHODS.gitPreparePullRequestThread);
      const input = {
        cwd: "/repo",
        reference: "123",
        mode: "worktree",
        threadId: ThreadId.make("thread"),
      };
      expect(registry.get(prepare.permissionAtom(env, input))).toBe(false);
      expect((yield* prepare.authorize(registry, env, input).pipe(Effect.flip)).requiredScope).toBe(
        AuthOrchestrationOperateScope,
      );
      yield* prepare.authorize(registry, env, { ...input, threadId: undefined });
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...grant(true),
          scopes: [AuthSourceControlWriteScope, AuthOrchestrationOperateScope],
          permissions: [AuthSourceControlWriteScope, AuthOrchestrationOperateScope],
        }),
      );
      expect(registry.get(prepare.permissionAtom(env, input))).toBe(true);
      yield* prepare.authorize(registry, env, input);
    }),
);

it.effect.each(["commit", "push", "commit_push", "create_pr", "commit_push_pr"] as const)(
  "%s needs thread read permission only when generating a PR from a thread",
  (action) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const command = createCommandPermissions(runtime, WS_METHODS.gitRunStackedAction);
      const input = { actionId: "action", cwd: "/repo", action };
      const withThread = { ...input, threadId: ThreadId.make("thread") };
      const session = {
        ...grant(false),
        scopes: [AuthSourceControlWriteScope],
        permissions: [AuthSourceControlWriteScope],
      };
      registry.set(sessions(env), AsyncResult.success(session));
      expect(registry.get(command.permissionAtom(env, input))).toBe(true);
      yield* command.authorize(registry, env, input);
      const readsThread = action === "create_pr" || action === "commit_push_pr";
      expect(registry.get(command.permissionAtom(env, withThread))).toBe(!readsThread);
      if (readsThread) {
        expect(yield* command.authorize(registry, env, withThread).pipe(Effect.flip)).toMatchObject(
          { requiredPermission: AuthOrchestrationReadScope },
        );
      } else {
        yield* command.authorize(registry, env, withThread);
      }
      registry.set(
        sessions(env),
        AsyncResult.success({
          ...session,
          scopes: [AuthSourceControlWriteScope, AuthOrchestrationReadScope],
          permissions: [AuthSourceControlWriteScope, AuthOrchestrationReadScope],
        }),
      );
      expect(registry.get(command.permissionAtom(env, withThread))).toBe(true);
      yield* command.authorize(registry, env, withThread);
    }),
);

it.effect(
  "refreshes linked environments after permitted writes and blocks a read-only session",
  () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const peer: PeerLinkSummary = {
        environmentId: EnvironmentId.make("peer"),
        label: "Box",
        urls: ["https://box.example.test"],
        access: "auto",
        linkedAt: DateTime.makeUnsafe("2026-10-01T12:00:00Z"),
        expiresAt: DateTime.makeUnsafe("2026-10-31T12:00:00Z"),
        lastReachedAt: null,
        lastError: null,
        status: "reachable",
      };
      let links: ReadonlyArray<PeerLinkSummary> = [];
      const client = {
        [WS_METHODS.peerLinksList]: () => Effect.sync(() => ({ links })),
        [WS_METHODS.peerLinksLink]: vi.fn(() =>
          Effect.sync(() => {
            links = [peer];
            return peer;
          }),
        ),
        [WS_METHODS.peerLinksUnlink]: vi.fn(() =>
          Effect.sync(() => {
            links = [];
            return { removed: true };
          }),
        ),
      };
      const supervisor = {
        target: new BearerConnectionTarget({
          environmentId: env,
          label: "Test",
          connectionId: "test",
        }),
        session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
        state: yield* SubscriptionRef.make({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
        }),
      } as EnvironmentSupervisor["Service"];
      const peerRuntime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry, {
          run: (id, effect) => {
            expect(id).toBe(env);
            return Effect.provideService(effect, EnvironmentSupervisor, supervisor);
          },
          followStream: (id, stream) => {
            expect(id).toBe(env);
            return Stream.provideService(stream, EnvironmentSupervisor, supervisor);
          },
        } as EnvironmentRegistry["Service"]),
      );
      const peerLinks = createPeerLinkEnvironmentAtoms(peerRuntime);
      const list = peerLinks.list({ environmentId: env, input: {} });
      registry.mount(list);
      const readLinks = AtomRegistry.getResult(registry, list, { suspendOnWaiting: true });
      const setAccess = (writable: boolean) =>
        registry.set(
          sessions(env),
          AsyncResult.success({
            ...grant(false),
            scopes: [AuthAccessReadScope, ...(writable ? [AuthAccessWriteScope] : [])],
            permissions: [AuthAccessReadScope, ...(writable ? [AuthAccessWriteScope] : [])],
          }),
        );
      registry.mount(sessions(other));
      registry.set(
        sessions(other),
        AsyncResult.success({
          ...grant(false),
          scopes: [AuthAccessWriteScope],
          permissions: [AuthAccessWriteScope],
        }),
      );
      setAccess(false);
      expect(yield* readLinks).toEqual({ links: [] });
      const linkInput = { url: peer.urls[0]!, pairingCode: "test-code", access: peer.access };
      const link = Effect.exit(
        peerLinks.link.run(registry, { environmentId: env, input: linkInput }),
      );
      const unlink = Effect.exit(
        peerLinks.unlink.run(registry, {
          environmentId: env,
          input: { environmentId: peer.environmentId },
        }),
      );
      expect(registry.get(peerLinks.link.permissionAtom(env))).toBe(false);
      const deniedLink = yield* link;
      expect(deniedLink._tag).toBe("Failure");
      if (deniedLink._tag === "Failure") {
        expect(Cause.squash(deniedLink.cause)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthAccessWriteScope,
        });
      }
      expect(client[WS_METHODS.peerLinksLink]).not.toHaveBeenCalled();
      setAccess(true);
      expect(registry.get(peerLinks.link.permissionAtom(env))).toBe(true);
      expect((yield* link)._tag).toBe("Success");
      expect(client[WS_METHODS.peerLinksLink]).toHaveBeenCalledExactlyOnceWith(linkInput);
      expect(yield* readLinks).toEqual({ links: [peer] });

      setAccess(false);
      expect(registry.get(peerLinks.unlink.permissionAtom(env))).toBe(false);
      const deniedUnlink = yield* unlink;
      expect(deniedUnlink._tag).toBe("Failure");
      if (deniedUnlink._tag === "Failure") {
        expect(Cause.squash(deniedUnlink.cause)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthAccessWriteScope,
        });
      }
      expect(client[WS_METHODS.peerLinksUnlink]).not.toHaveBeenCalled();
      expect(yield* readLinks).toEqual({ links: [peer] });
      setAccess(true);
      expect(registry.get(peerLinks.unlink.permissionAtom(env))).toBe(true);
      expect((yield* unlink)._tag).toBe("Success");
      expect(client[WS_METHODS.peerLinksUnlink]).toHaveBeenCalledExactlyOnceWith({
        environmentId: peer.environmentId,
      });
      expect(yield* readLinks).toEqual({ links: [] });
    }),
);

it.effect("requires access management to answer a link request", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    registry.set(sessions(env), AsyncResult.success(grant(true)));
    const answer = createCommandPermissions(runtime, WS_METHODS.peerLinksAnswerRequest);
    expect(registry.get(answer.permissionAtom(env))).toBe(false);
    expect((yield* answer.authorize(registry, env).pipe(Effect.flip)).requiredPermission).toBe(
      AuthAccessWriteScope,
    );
    registry.set(
      sessions(env),
      AsyncResult.success({
        ...grant(false),
        scopes: [AuthAccessWriteScope],
        permissions: [AuthAccessWriteScope],
      }),
    );
    expect(registry.get(answer.permissionAtom(env))).toBe(true);
    yield* answer.authorize(registry, env);
  }),
);

it.effect("honors exact empty permissions and preserves legacy parent grants", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const git = createCommandPermissions(runtime, WS_METHODS.vcsInit);
    registry.set(sessions(env), AsyncResult.success({ ...grant(true), permissions: [] }));
    expect(registry.get(git.permissionAtom(env))).toBe(false);
    const denied = yield* git.authorize(registry, env).pipe(Effect.flip);
    expect(denied).toMatchObject({
      requiredPermission: AuthSourceControlWriteScope,
      requiredScope: AuthOrchestrationOperateScope,
    });
    const { permissions: _exact, ...legacy } = grant(true);
    registry.set(sessions(env), AsyncResult.success(legacy));
    expect(registry.get(git.permissionAtom(env))).toBe(true);
    yield* git.authorize(registry, env);
  }),
);

it.effect("rejects protected unary and streamed RPCs outside a guarded command", () =>
  Effect.gen(function* () {
    let writes = 0;
    const session = {
      client: {
        [WS_METHODS.scheduledTasksDelete]: () =>
          Effect.sync(() => {
            writes++;
            return { id: ScheduledTaskId.make("task") };
          }),
        [WS_METHODS.gitRunStackedAction]: () =>
          Stream.fromEffect(
            Effect.sync(() => {
              writes++;
            }),
          ),
      },
    } as unknown as RpcSession;
    const supervisor = {
      target: { environmentId: env, label: "target" },
      session: yield* SubscriptionRef.make(Option.some(session)),
    } as unknown as EnvironmentSupervisor["Service"];
    const unary = yield* requestGuarded(WS_METHODS.scheduledTasksDelete, {
      id: ScheduledTaskId.make("task"),
    }).pipe(Effect.provideService(EnvironmentSupervisor, supervisor), Effect.flip);
    expect(unary._tag).toBe("EnvironmentAuthorizationError");
    const streamed = yield* runStreamGuarded(WS_METHODS.gitRunStackedAction, {
      actionId: "test-action",
      cwd: "/repo",
      action: "commit",
    }).pipe(Stream.runDrain, Effect.provideService(EnvironmentSupervisor, supervisor), Effect.flip);
    expect(streamed._tag).toBe("EnvironmentAuthorizationError");
    expect(writes).toBe(0);
  }),
);
