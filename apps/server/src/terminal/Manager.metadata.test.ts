import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_TERMINAL_ID,
  ProviderInstanceId,
  ThreadId,
  type TerminalWorkspaceEnvironmentState,
} from "@t3tools/contracts";
import {
  WorkspaceEnvironmentService,
  type WorkspaceEnvironmentChangeEvent,
  type WorkspaceEnvironmentPolicyRequest,
  type WorkspaceEnvironmentResolution,
} from "@t3tools/provider-core/server/workspaceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { PtyExitEvent, PtySpawnInput } from "@t3tools/shared/PtyAdapter";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";
import * as ProcessRunner from "../processRunner.ts";
import { makeWithOptions } from "./Manager.ts";

const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const services = Layer.mergeAll(node, ProcessRunner.layer.pipe(Layer.provide(node)));

const createManager = Effect.fnUntraced(function* (host?: {
  readonly shell: string;
  readonly env: NodeJS.ProcessEnv;
  readonly resolveProviderInstanceEnvironment?: (
    id: string,
    env: Record<string, string> | undefined,
  ) => Effect.Effect<{ env: Record<string, string>; unset: readonly string[] }>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped();
  const exitListeners = new Map<number, (event: PtyExitEvent) => void>();
  const spawns: PtySpawnInput[] = [];
  const killed: number[] = [];
  let nextPid = 9000;
  const manager = yield* makeWithOptions({
    logsDir: cwd,
    maxRetainedInactiveSessions: 2,
    processKillGraceMs: 0,
    ...(host === undefined ? {} : { env: host.env, shellResolver: () => host.shell }),
    ...(host?.resolveProviderInstanceEnvironment === undefined
      ? {}
      : { resolveProviderInstanceEnvironment: host.resolveProviderInstanceEnvironment }),
    ptyAdapter: {
      spawn: (input) =>
        Effect.sync(() => {
          spawns.push(input);
          const pid = nextPid++;
          return {
            pid,
            write: () => {},
            resize: () => {},
            kill: () => {
              killed.push(pid);
              exitListeners.get(pid)?.({ exitCode: 0, signal: null });
            },
            onData: () => () => {},
            onExit: (listener: (event: PtyExitEvent) => void) => {
              exitListeners.set(pid, listener);
              return () => exitListeners.delete(pid);
            },
          };
        }),
    },
    foregroundProcessGroup: (pid) => Effect.succeed(pid),
  }).pipe(
    Effect.provideService(SpawnExecutableResolution, (command, _, env) =>
      command === "bash" ? `${env.PATH?.split(":")[0]}/bash` : command,
    ),
  );

  const input = (threadId: string) => ({
    cwd,
    threadId: ThreadId.make(threadId),
    terminalId: DEFAULT_TERMINAL_ID,
  });
  return { manager, input, exitListeners, spawns, killed };
});

it.layer(services, { excludeTestServices: true })("terminal metadata", (it) => {
  it.effect("recovers a stalled metadata feed with a snapshot and later changes", () =>
    Effect.gen(function* () {
      const { manager, input } = yield* createManager();
      const initial = input("initial");
      const churn = input("churn");
      const marker = input("marker");
      const later = input("later");
      const stalled = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const observed = yield* Deferred.make<void>();
      const afterSnapshot = yield* Deferred.make<void>();
      let snapshots = 0;
      const ids = new Set<string>();

      yield* Effect.acquireRelease(
        manager.subscribeMetadata((event) =>
          Effect.gen(function* () {
            if (event.type === "snapshot") {
              snapshots += 1;
              ids.clear();
              for (const terminal of event.terminals) ids.add(terminal.threadId);
              if (ids.has(marker.threadId)) {
                yield* manager.close(initial).pipe(Effect.orDie);
                yield* manager.open(later).pipe(Effect.orDie);
                yield* Deferred.succeed(observed, undefined);
              }
            } else if (event.type === "upsert") {
              const { threadId } = event.terminal;
              ids.add(threadId);
              if (threadId === initial.threadId) {
                yield* Deferred.succeed(stalled, undefined);
                yield* Deferred.await(resume);
              }
              if (threadId === marker.threadId) yield* Deferred.succeed(observed, undefined);
              if (threadId === later.threadId) yield* Deferred.succeed(afterSnapshot, undefined);
            } else {
              ids.delete(event.threadId);
            }
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      );

      yield* manager.open(initial);
      yield* Deferred.await(stalled);
      for (let index = 0; index < 160; index += 1) {
        yield* manager.open(churn);
        yield* manager.close(churn);
      }
      yield* manager.open(marker);
      yield* Deferred.succeed(resume, undefined);
      yield* Deferred.await(observed);
      expect(snapshots).toBe(2);
      yield* Deferred.await(afterSnapshot);
      expect([...ids]).toEqual([marker.threadId, later.threadId]);
    }),
  );

  it.effect(
    "applies only the PTY's allowed workspace layer and publishes stale state without restarting",
    () =>
      Effect.gen(function* () {
        let listener: ((event: WorkspaceEnvironmentChangeEvent) => void) | undefined;
        let approved = true;
        let borrowedGeneration = "borrowed-generation";
        let exports = 0;
        let cancelExport = false;
        const resolve = ({
          cwd,
          providerRoot,
          baselineGeneration,
        }: WorkspaceEnvironmentPolicyRequest) =>
          Effect.sync(() => {
            exports++;
            if (cancelExport)
              return {
                status: "error",
                cwd,
                baselineGeneration,
                cancelled: true,
                reason: "Cancelled",
              } as const;
            return resolveState(cwd, providerRoot, baselineGeneration);
          });
        const resolveState = (
          cwd: string,
          providerRoot: string | undefined,
          baselineGeneration: string,
        ): WorkspaceEnvironmentResolution =>
          !approved
            ? { status: "not-allowed", cwd, baselineGeneration, rcPath: `${cwd}/.envrc` }
            : {
                status: "ready",
                source: providerRoot === undefined ? "approved-local" : "borrowed-provider",
                cwd,
                baselineGeneration,
                rcPath: `${cwd}/.envrc`,
                generation: providerRoot === undefined ? "local-generation" : borrowedGeneration,
                delta: {
                  PATH: "/checkout/bin",
                  WORKSPACE_VALUE: "workspace",
                  REMOVE_ME: null,
                  DIRENV_DIFF: "private",
                },
                resolvedAtMs: 0,
              };
        const workspace = {
          subscribe: (next) =>
            Effect.sync(() => {
              listener = next;
              return () => {
                listener = undefined;
              };
            }),
          resolve,
          resolveWorkspaceEnvironmentForPolicy: resolve,
          inspect: ({ cwd, providerRoot, baselineGeneration }) =>
            Effect.sync(() => {
              const status = resolveState(cwd, providerRoot, baselineGeneration);
              return {
                cwd,
                canonicalCwd: cwd,
                status: status.status,
                canApprove: status.status === "not-allowed",
                ...(status.status === "ready"
                  ? { source: status.source, generation: status.generation }
                  : {}),
              };
            }),
          invalidate: (cwd) =>
            Effect.sync(() => {
              listener?.({ cwd, canonicalCwd: cwd, kind: "invalidated" });
            }),
        } satisfies Partial<WorkspaceEnvironmentService["Service"]>;
        const { manager, input, spawns, killed } = yield* createManager({
          shell: "bash",
          env: {
            PATH: "/host/bin",
            REMOVE_ME: "host",
            WORKSPACE_VALUE: "host",
            UNSET_INSTANCE: "host",
          },
          resolveProviderInstanceEnvironment: (id, env) =>
            Effect.sync(() => ({
              env: { ...env, INSTANCE: id },
              unset: ["UNSET_INSTANCE"],
            })),
        }).pipe(
          Effect.provide(Layer.mock(WorkspaceEnvironmentService)(workspace)),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        const local = input("local");
        const interactive = input("interactive");
        const script = input("script");
        const opened = yield* manager.open(local);
        expect(opened.workspaceEnvironment).toMatchObject({
          source: "approved-local",
          applied: false,
          appliedGeneration: "local-generation",
          stale: false,
        });
        expect(spawns[0]?.env.WORKSPACE_VALUE).toBe("host");
        expect(spawns[0]?.env.REMOVE_ME).toBe("host");
        expect(spawns[0]?.env).not.toHaveProperty("DIRENV_DIFF");

        const providerRoot = { workspaceProviderRoot: "/provider" };
        const borrowed = yield* manager.open(interactive, providerRoot);
        expect(borrowed.workspaceEnvironment).toMatchObject({
          source: "borrowed-provider",
          applied: false,
          stale: false,
        });
        expect(spawns[1]?.env.WORKSPACE_VALUE).toBe("host");
        expect(exports).toBe(0);
        const scriptInput = {
          ...script,
          worktreePath: script.cwd,
          rows: 35,
          providerInstanceId: ProviderInstanceId.make("setup-instance"),
          env: { BASH_ENV: "/host-hook", SETUP_VALUE: "configured" },
        };
        const hookFree = yield* manager.open(scriptInput, {
          ...providerRoot,
          hookFreeBorrowed: true,
        });
        expect(hookFree.workspaceEnvironment).toMatchObject({
          source: "borrowed-provider",
          applied: true,
          hookFreeBorrowed: true,
          stale: false,
        });
        expect(spawns[2]?.args).toEqual(["--noprofile", "--norc"]);
        expect(spawns[2]?.shell).toBe("/host/bin/bash");
        expect(spawns[2]?.env.PATH).toBe("/checkout/bin");
        expect(spawns[2]?.env.WORKSPACE_VALUE).toBe("workspace");
        expect(spawns[2]?.env).not.toHaveProperty("BASH_ENV");
        expect(spawns[2]?.env).not.toHaveProperty("REMOVE_ME");

        const approvedScript = yield* manager.open(input("local-script"), {
          hookFreeBorrowed: true,
        });
        expect(approvedScript.workspaceEnvironment).toMatchObject({
          source: "approved-local",
          applied: true,
          stale: false,
        });
        expect(approvedScript.workspaceEnvironment).not.toHaveProperty("hookFreeBorrowed");
        expect(spawns[3]?.args).toEqual(["--noprofile", "--norc"]);
        expect(spawns[3]?.env).not.toHaveProperty("REMOVE_ME");

        const unsupported = yield* manager.open(
          { ...input("unsupported"), env: { T3CODE_TERMINAL_SHELL: "/bin/custom-shell" } },
          { ...providerRoot, hookFreeBorrowed: true },
        );
        expect(unsupported.workspaceEnvironment).toMatchObject({
          source: "borrowed-provider",
          applied: false,
          stale: false,
        });
        expect(spawns[4]?.env.WORKSPACE_VALUE).toBe("host");

        approved = false;
        const unapproved = {
          ...input("unapproved"),
          cwd: yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
        };
        const denied = yield* manager.open(unapproved);
        expect(denied.workspaceEnvironment).toMatchObject({
          status: "not-allowed",
          applied: false,
          stale: false,
        });
        expect(spawns[5]?.env.WORKSPACE_VALUE).toBe("host");
        const approvedMetadata = yield* Deferred.make<TerminalWorkspaceEnvironmentState>();
        const deniedMetadata = yield* Deferred.make<TerminalWorkspaceEnvironmentState>();

        const metadata = yield* Deferred.make<TerminalWorkspaceEnvironmentState>();
        const attached = yield* Deferred.make<TerminalWorkspaceEnvironmentState>();
        yield* Effect.acquireRelease(
          manager.subscribeMetadata((event) => {
            if (event.type !== "upsert" || event.terminal.workspaceEnvironment?.stale !== true) {
              return Effect.void;
            }
            if (event.terminal.threadId === unapproved.threadId) {
              if (event.terminal.workspaceEnvironment.status === "denied") {
                return Deferred.succeed(deniedMetadata, event.terminal.workspaceEnvironment).pipe(
                  Effect.asVoid,
                );
              }
              if (event.terminal.workspaceEnvironment.status !== "ready") return Effect.void;
              return Deferred.succeed(approvedMetadata, event.terminal.workspaceEnvironment).pipe(
                Effect.asVoid,
              );
            }
            return event.terminal.threadId === local.threadId
              ? Deferred.succeed(metadata, event.terminal.workspaceEnvironment).pipe(Effect.asVoid)
              : Effect.void;
          }),
          (stop) => Effect.sync(stop),
        );
        yield* Effect.acquireRelease(
          manager.observeStream(local, (event) =>
            event.type === "snapshot" && event.snapshot.workspaceEnvironment?.stale === true
              ? Deferred.succeed(attached, event.snapshot.workspaceEnvironment).pipe(Effect.asVoid)
              : Effect.void,
          ),
          (stop) => Effect.sync(stop),
        );
        yield* workspace.invalidate(local.cwd);
        expect(yield* Deferred.await(attached)).toEqual(yield* Deferred.await(metadata));
        expect(yield* manager.open(local)).toMatchObject({
          pid: opened.pid,
          status: "running",
          workspaceEnvironment: { stale: true },
        });
        listener?.({
          kind: "resolved",
          cwd: unapproved.cwd,
          canonicalCwd: unapproved.cwd,
          status: "denied",
        });
        expect(yield* Deferred.await(deniedMetadata)).toMatchObject({
          status: "denied",
          applied: false,
          stale: true,
        });
        listener?.({
          kind: "approved",
          cwd: unapproved.cwd,
          canonicalCwd: unapproved.cwd,
          status: "ready",
          source: "approved-local",
          generation: "approved-generation",
        });
        expect(yield* Deferred.await(approvedMetadata)).toMatchObject({
          status: "ready",
          source: "approved-local",
          currentGeneration: "approved-generation",
          applied: false,
          stale: true,
        });
        expect(killed).toEqual([]);

        expect(
          yield* manager.restart({ threadId: script.threadId, expectedPid: -1 }).pipe(Effect.flip),
        ).toMatchObject({ _tag: "TerminalProcessChangedError" });
        expect(killed).toEqual([]);
        expect(spawns).toHaveLength(6);

        if (hookFree.pid === null) return yield* Effect.die("Expected the setup PTY to be running");
        approved = true;
        borrowedGeneration = "new-borrowed-generation";
        const restarted = yield* manager.restart({
          threadId: script.threadId,
          expectedPid: hookFree.pid,
          cols: 81,
        });
        expect(restarted.pid).not.toBe(hookFree.pid);
        expect(restarted).toMatchObject({
          cwd: script.cwd,
          worktreePath: script.cwd,
          label: hookFree.label,
          workspaceEnvironment: {
            source: "borrowed-provider",
            applied: true,
            appliedGeneration: borrowedGeneration,
            hookFreeBorrowed: true,
            stale: false,
          },
        });
        expect(spawns[6]).toMatchObject({
          cwd: script.cwd,
          shell: "/host/bin/bash",
          cols: 81,
          rows: 35,
          env: { INSTANCE: "setup-instance", SETUP_VALUE: "configured", PATH: "/checkout/bin" },
        });
        expect(spawns[6]?.env).not.toHaveProperty("UNSET_INSTANCE");
        expect(spawns[6]?.env).not.toHaveProperty("REMOVE_ME");
        expect(
          yield* manager
            .restart({ threadId: script.threadId, expectedPid: hookFree.pid })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "TerminalProcessChangedError" });
        expect(spawns).toHaveLength(7);
        cancelExport = true;
        const cancelled = yield* manager.open(input("cancelled"), {
          ...providerRoot,
          hookFreeBorrowed: true,
        });
        expect(cancelled).toMatchObject({ status: "error", pid: null });
        expect(spawns).toHaveLength(7);
      }),
  );
});
