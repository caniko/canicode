import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ExecutionRunId,
  ExecutionRunsStartInput,
  PlanThreadId,
  ProjectId,
  WS_METHODS,
  type ExecutionRunsEventsResult,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { vi } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  cancelExecutionRunCommand,
  executionPlanCommissioningQueryAtomFamily,
  executionRunEventsSubscriptionAtomFamily,
  executionRunQueryAtomFamily,
  executionRunsListQueryAtomFamily,
  hasExecutionRunsCapability,
  pauseExecutionRunCommand,
  resumeExecutionRunCommand,
  retryExecutionRunNodeCommand,
  startExecutionRunCommand,
} from "../index.ts";

// Keep the runtime scheduler and RPC dispatch real; no HTTP session in this fixture.
vi.mock(import("./commandPermissions.ts"), async (load) => {
  const { createCommandPermissions } = await load();
  return {
    createCommandPermissions: (...args) => ({
      ...createCommandPermissions(...args),
      authorize: () => Effect.void,
    }),
  };
});

const environmentId = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const projectId = ProjectId.make("project");
const otherProject = ProjectId.make("other");
const runId = ExecutionRunId.make("run");
const target = { environmentId, input: { projectId, runId } };
const project = { environmentId, input: { projectId } };
const start = Schema.decodeSync(ExecutionRunsStartInput)({
  projectId,
  requestId: "request",
  preparedPlanId: "plan",
  baseBranchRef: "main",
  maxConcurrency: 1,
  expectedRolesRevision: 0,
  expectedPolicySnapshot: null,
});

const first = PlanThreadId.make("T1");
const second = PlanThreadId.make("T2");
const control = { ...target.input, expectedRevision: 1 };

function event(revision: number, planThreadId: PlanThreadId): ExecutionRunsEventsResult {
  return {
    run: {
      id: runId,
      environmentId,
      projectId,
      preparedPlanId: start.preparedPlanId,
      baseBranchRef: start.baseBranchRef,
      maxConcurrency: 1,
      status: "running",
      revision,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      completedAt: null,
      nodeCount: 2,
    },
    changedNodes: {
      [planThreadId]: {
        planThreadId,
        status: "pending",
        attempt: revision,
        fixCyclesUsed: 0,
        runtimeThreadId: null,
        reviewerThreadId: null,
        worktreePath: null,
        baseRefSha: null,
        headCommitSha: null,
        peakTokensObserved: 0,
        handoffs: [],
        diffViolations: [],
        blockingReason: null,
        startedAt: null,
        completedAt: null,
      },
    },
  };
}

const setup = Effect.fnUntraced(function* (client: (id: EnvironmentId) => object) {
  const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();
  for (const id of [environmentId, remote]) {
    const service = {
      target: { environmentId: id },
      state: yield* SubscriptionRef.make({ phase: "connected" }),
      prepared: yield* SubscriptionRef.make(Option.none()),
      session: yield* SubscriptionRef.make(Option.some({ client: client(id) })),
    } as unknown as EnvironmentSupervisor["Service"];
    supervisors.set(id, service);
  }
  const supervisor = (id: EnvironmentId) => supervisors.get(id)!;
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry, {
      run: (id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor(id)),
      followStream: (id, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor, supervisor(id)),
    } as EnvironmentRegistry["Service"]),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  return { runtime, registry, supervisor };
});

describe("execution runs", () => {
  it("requires an explicit capability", () => {
    expect(hasExecutionRunsCapability({ executionRunsV1: true })).toBe(true);
    for (const config of [null, undefined, {}, { executionRunsV1: false }]) {
      expect(hasExecutionRunsCapability(config)).toBe(false);
    }
  });

  it.effect("caches equal query inputs but separates environments, projects, runs and pages", () =>
    Effect.gen(function* () {
      const calls = vi.fn((_id: EnvironmentId) => Effect.succeed({ run: null }));
      const { runtime, registry } = yield* setup((id) => ({
        [WS_METHODS.executionRunsGet]: () => calls(id),
      }));
      const get = executionRunQueryAtomFamily(runtime);
      const cached = get(target);
      const again = executionRunQueryAtomFamily(runtime)({
        environmentId,
        input: { runId, projectId },
      });
      expect(again).toBe(cached);
      const otherRun = get({
        environmentId,
        input: { projectId, runId: ExecutionRunId.make("two") },
      });
      expect(otherRun).not.toBe(cached);
      const other = get({ ...target, environmentId: remote });
      for (const atom of [cached, again, other]) registry.mount(atom);
      yield* AtomRegistry.getResult(registry, cached);
      yield* AtomRegistry.getResult(registry, other);
      expect(calls).toHaveBeenCalledTimes(2);
      expect(calls).toHaveBeenCalledWith(environmentId);
      expect(calls).toHaveBeenCalledWith(remote);
      for (const family of [
        executionRunsListQueryAtomFamily,
        executionPlanCommissioningQueryAtomFamily,
      ]) {
        const query = family(runtime);
        expect(query({ environmentId, input: { projectId } })).toBe(query(project));
        expect(query({ ...project, environmentId: remote })).not.toBe(query(project));
        expect(query({ environmentId, input: { projectId: otherProject } })).not.toBe(
          query(project),
        );
      }
      const list = executionRunsListQueryAtomFamily(runtime);
      expect(list({ environmentId, input: { projectId, limit: 1 } })).not.toBe(list(project));
    }),
  );

  it.effect(
    "queues all controls behind start without blocking another environment or project",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const admitted = yield* Deferred.make<void>();
        const calls: string[] = [];
        const { runtime, registry } = yield* setup((id) => {
          const record = (name: string) => (input: typeof project.input) =>
            Effect.gen(function* () {
              calls.push(`${id}:${input.projectId}:${name}`);
              if (name === "start") {
                yield* Deferred.succeed(admitted, undefined);
                yield* Deferred.await(gate);
              }
              return { run: { id: runId } };
            });
          return {
            [WS_METHODS.executionRunsStart]: record("start"),
            [WS_METHODS.executionRunsPause]: record("pause"),
            [WS_METHODS.executionRunsResume]: record("resume"),
            [WS_METHODS.executionRunsCancel]: record("cancel"),
            [WS_METHODS.executionRunsRetryNode]: record("retry"),
          };
        });
        const pause = pauseExecutionRunCommand(runtime);
        const command = { environmentId, input: control };
        const started = yield* startExecutionRunCommand(runtime)
          .run(registry, { environmentId, input: start })
          .pipe(Effect.forkChild);
        yield* Deferred.await(admitted);
        expect(calls).toEqual(["local:project:start"]);
        const queued = yield* Effect.forEach(
          [
            pause.run(registry, command),
            resumeExecutionRunCommand(runtime).run(registry, command),
            cancelExecutionRunCommand(runtime).run(registry, command),
            retryExecutionRunNodeCommand(runtime).run(registry, {
              environmentId,
              input: { ...control, planThreadId: first },
            }),
          ],
          Effect.forkChild({ startImmediately: true }),
        );
        yield* pause.run(registry, { ...command, environmentId: remote });
        yield* pause.run(registry, {
          environmentId,
          input: { ...control, projectId: otherProject },
        });
        expect(calls).toEqual(["local:project:start", "remote:project:pause", "local:other:pause"]);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(started);
        yield* Fiber.joinAll(queued);
        expect(calls.slice(3)).toEqual([
          "local:project:pause",
          "local:project:resume",
          "local:project:cancel",
          "local:project:retry",
        ]);
      }),
  );

  it.effect(
    "refreshes mounted pages and detail after start and failed controls only in their scope",
    () =>
      Effect.gen(function* () {
        const listCalls = vi.fn(() => Effect.succeed({ runs: [], nextCursor: null }));
        const getCalls = vi.fn(() => Effect.succeed({ run: null }));
        const remoteCalls = vi.fn(() => Effect.succeed({ run: null }));
        const { runtime, registry } = yield* setup((id) => ({
          [WS_METHODS.executionRunsGet]: id === remote ? remoteCalls : getCalls,
          [WS_METHODS.executionRunsList]: listCalls,
          [WS_METHODS.executionRunsStart]: () => Effect.succeed({ run: { id: runId } }),
          [WS_METHODS.executionRunsPause]: () => Effect.fail("conflict"),
        }));
        const get = executionRunQueryAtomFamily(runtime);
        const list = executionRunsListQueryAtomFamily(runtime);
        const detail = get(target);
        const remoteDetail = get({ ...target, environmentId: remote });
        const pages = [list(project), list({ environmentId, input: { projectId, limit: 2 } })];
        for (const atom of [detail, remoteDetail]) registry.mount(atom);
        for (const atom of pages) registry.mount(atom);
        const refreshed = Effect.fnUntraced(function* (times: number) {
          for (const atom of [detail, remoteDetail])
            yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
          for (const atom of pages)
            yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
          expect(listCalls).toHaveBeenCalledTimes(2 * times);
          expect(getCalls).toHaveBeenCalledTimes(times);
          expect(remoteCalls).toHaveBeenCalledTimes(1);
        });
        yield* refreshed(1);
        yield* startExecutionRunCommand(runtime).run(registry, { environmentId, input: start });
        yield* refreshed(2);
        const failure = yield* Effect.flip(
          pauseExecutionRunCommand(runtime).run(registry, { environmentId, input: control }),
        );
        expect(failure).toBe("conflict");
        yield* refreshed(3);
      }),
  );

  it.effect("fills a missing node revision without rolling back the summary or newer nodes", () =>
    Effect.gen(function* () {
      const snapshot = event(1, first);
      const newest = event(3, second);
      const late = event(2, first);
      const { registry, runtime } = yield* setup(() => ({
        [WS_METHODS.executionRunsEvents]: () =>
          Stream.make(
            {
              ...snapshot,
              changedNodes: { ...snapshot.changedNodes, ...event(1, second).changedNodes },
            },
            newest,
            { ...late, changedNodes: { ...late.changedNodes, ...event(2, second).changedNodes } },
            snapshot,
          ),
      }));
      const atom = executionRunEventsSubscriptionAtomFamily(runtime)(target);
      const result = yield* AtomRegistry.toStreamResult(registry, atom).pipe(
        Stream.filter((value) => value.changedNodes[first]?.attempt === late.run.revision),
        Stream.runHead,
      );
      expect(Option.getOrThrow(result)).toEqual({
        run: newest.run,
        changedNodes: { ...late.changedNodes, ...newest.changedNodes },
      });
    }),
  );

  it.effect("merges deltas by revision, dropping duplicate, stale and foreign frames", () =>
    Effect.gen(function* () {
      const initial = event(2, first);
      const next = event(3, second);
      const foreign = event(9, first);
      const events = vi.fn(() =>
        Stream.make(
          event(1, second),
          initial,
          { ...foreign, run: { ...foreign.run, projectId: otherProject } },
          { ...foreign, run: { ...foreign.run, environmentId: remote } },
          { ...foreign, run: { ...foreign.run, id: ExecutionRunId.make("other") } },
          next,
          event(3, first),
          event(2, second),
        ),
      );
      const { runtime, registry, supervisor } = yield* setup(() => ({
        [WS_METHODS.executionRunsEvents]: events,
      }));
      const subscribe = executionRunEventsSubscriptionAtomFamily(runtime);
      const input = { ...target.input, afterRevision: 1 };
      const atom = subscribe({ environmentId, input });
      expect(subscribe({ environmentId, input: { afterRevision: 1, runId, projectId } })).toBe(
        atom,
      );
      expect(subscribe({ environmentId: remote, input })).not.toBe(atom);
      expect(subscribe(target)).not.toBe(atom);
      registry.mount(atom);
      const expectLatest = Effect.fnUntraced(function* (latest: ExecutionRunsEventsResult) {
        const result = yield* AtomRegistry.toStreamResult(registry, atom).pipe(
          Stream.filter((value) => value.run.revision >= latest.run.revision),
          Stream.runHead,
        );
        expect(Option.getOrThrow(result)).toEqual({
          run: latest.run,
          changedNodes: { ...initial.changedNodes, ...latest.changedNodes },
        });
      });
      yield* expectLatest(next);
      expect(events).toHaveBeenCalledWith(input);

      const latest = event(4, second);
      events.mockImplementation(() => Stream.make(event(3, first), latest));
      const { session } = supervisor(environmentId);
      yield* SubscriptionRef.update(
        session,
        Option.map((value) => ({ ...value })),
      );
      yield* expectLatest(latest);
    }),
  );
});
