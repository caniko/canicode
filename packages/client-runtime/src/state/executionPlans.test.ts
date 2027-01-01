import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ExecutionPlanStaleResolutionError,
  PlanId,
  ProjectId,
  WS_METHODS,
  type ExecutionPlansPrepareInput,
} from "@t3tools/contracts";
import {
  Cache,
  type Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  checkExecutionPlanBindingsCommand,
  deletePreparedExecutionPlanCommand,
  executionPlanContextQueryAtomFamily,
  hasExecutionPlansCapability,
  prepareExecutionPlanCommand,
  preparedExecutionPlanQueryAtomFamily,
  preparedExecutionPlansQueryAtomFamily,
  setExecutionPlanRoleDefaultsCommand,
} from "./executionPlans.ts";

const environmentId = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const projectId = ProjectId.make("project");
const other = ProjectId.make("other");
const planId = PlanId.make("plan");
const target = { environmentId, input: { projectId } };
const prepareInput: ExecutionPlansPrepareInput = {
  projectId,
  requestId: "request",
  source: "plan",
  expectedBindings: [],
  expectedRolesRevision: 1,
  expectedPolicySnapshot: null,
};

type Supervisor = Context.Service.Shape<typeof EnvironmentSupervisor>;

const setup = Effect.fnUntraced(function* (clientFor: (id: EnvironmentId) => object) {
  const supervisors = yield* Cache.make({
    capacity: 2,
    lookup: Effect.fnUntraced(function* (id: EnvironmentId) {
      const prepared = {
        httpAuthorization: { _tag: "Bearer", token: "test" },
        httpBaseUrl: "https://example.invalid",
      };
      return {
        target: { environmentId: id },
        state: yield* SubscriptionRef.make({ phase: "connected" }),
        session: yield* SubscriptionRef.make(Option.some({ client: clientFor(id) })),
        prepared: yield* SubscriptionRef.make(Option.some(prepared)),
      } as unknown as Supervisor;
    }),
  });
  const http = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          authenticated: true,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "test",
          },
          scopes: ["orchestration:operate", "settings:write"],
        }),
      ),
    ),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(HttpClient.HttpClient, http),
      Layer.succeed(EnvironmentRegistry, {
        followStream: (id, stream) =>
          Stream.unwrap(
            Effect.map(Cache.get(supervisors, id), (supervisor) =>
              Stream.provideService(stream, EnvironmentSupervisor, supervisor),
            ),
          ),
        run: (id, effect) =>
          Effect.flatMap(Cache.get(supervisors, id), (supervisor) =>
            Effect.provideService(effect, EnvironmentSupervisor, supervisor),
          ),
      } as Context.Service.Shape<typeof EnvironmentRegistry>),
    ),
  );
  return { runtime, registry };
});

it.effect("caches equivalent reads without sharing results across environments or projects", () =>
  Effect.gen(function* () {
    let calls = 0;
    const { runtime, registry } = yield* setup((id) => ({
      [WS_METHODS.executionPlansList]: (input: { projectId: ProjectId }) =>
        Effect.succeed({ plans: [], nextCursor: `${id}/${input.projectId}/${++calls}` }),
    }));
    const list = preparedExecutionPlansQueryAtomFamily(runtime);
    const first = list(target);
    registry.mount(first);
    expect(yield* AtomRegistry.getResult(registry, first)).toEqual({
      plans: [],
      nextCursor: "local/project/1",
    });
    const same = preparedExecutionPlansQueryAtomFamily(runtime)({
      environmentId,
      input: { projectId },
    });
    expect(same).toBe(first);
    const elsewhere = list({ ...target, environmentId: remote });
    const sibling = list({ environmentId, input: { projectId: other } });
    expect(yield* AtomRegistry.getResult(registry, elsewhere)).toMatchObject({
      nextCursor: "remote/project/2",
    });
    expect(yield* AtomRegistry.getResult(registry, sibling)).toMatchObject({
      nextCursor: "local/other/3",
    });
  }),
);

it.effect(
  "refreshes only the affected list pages and deleted detail, including after stale prepare",
  () =>
    Effect.gen(function* () {
      const stale = new ExecutionPlanStaleResolutionError({
        reason: "bindings",
        detail: "changed",
      });
      let version = 0;
      const { runtime, registry } = yield* setup(() => ({
        [WS_METHODS.executionPlansList]: () =>
          Effect.succeed({ plans: [], nextCursor: `revision-${version}` }),
        [WS_METHODS.executionPlansGet]: () =>
          Effect.succeed({ plan: version === 2 ? null : { planId } }),
        [WS_METHODS.executionPlansPrepare]: () => Effect.fail(stale),
        [WS_METHODS.executionPlansDelete]: () => Effect.succeed({ deleted: true }),
      }));
      const list = preparedExecutionPlansQueryAtomFamily(runtime);
      const first = list(target);
      const page = list({ environmentId, input: { projectId, cursor: "next", limit: 5 } }, "panel");
      const elsewhere = list({ ...target, environmentId: remote });
      const sibling = list({ environmentId, input: { projectId: other } });
      const detailTarget = { environmentId, input: { projectId, planId } };
      const detail = preparedExecutionPlanQueryAtomFamily(runtime)(detailTarget);
      for (const atom of [first, page, elsewhere, sibling]) {
        registry.mount(atom);
        yield* AtomRegistry.getResult(registry, atom);
      }
      registry.mount(detail);
      expect((yield* AtomRegistry.getResult(registry, detail)).plan).not.toBeNull();
      version = 1;
      const prepare = prepareExecutionPlanCommand(runtime);
      const error = yield* Effect.flip(
        prepare.run(registry, { environmentId, input: prepareInput }),
      );
      expect(error).toBe(stale);
      for (const atom of [first, page]) {
        expect((yield* AtomRegistry.getResult(registry, atom)).nextCursor).toBe("revision-1");
      }
      version = 2;
      yield* deletePreparedExecutionPlanCommand(runtime).run(registry, detailTarget);
      for (const atom of [first, page]) {
        expect((yield* AtomRegistry.getResult(registry, atom)).nextCursor).toBe("revision-2");
      }
      expect((yield* AtomRegistry.getResult(registry, detail)).plan).toBeNull();
      for (const atom of [elsewhere, sibling]) {
        expect((yield* AtomRegistry.getResult(registry, atom)).nextCursor).toBe("revision-0");
      }
    }),
);

it.effect("refreshes context after a defaults CAS conflict and preserves the server error", () =>
  Effect.gen(function* () {
    const stale = new ExecutionPlanStaleResolutionError({
      reason: "rolesRevision",
      detail: "changed",
    });
    let rolesRevision = 1;
    const { runtime, registry } = yield* setup((id) => ({
      [WS_METHODS.executionPlansContext]: () =>
        Effect.succeed({ environmentId: id, routing: { rolesRevision } }),
      [WS_METHODS.executionPlansSetDefaults]: () => Effect.fail(stale),
    }));
    const context = executionPlanContextQueryAtomFamily(runtime)(target);
    registry.mount(context);
    const read = AtomRegistry.getResult(registry, context);
    expect((yield* read).routing.rolesRevision).toBe(1);
    rolesRevision = 2;
    const save = setExecutionPlanRoleDefaultsCommand(runtime).run(registry, {
      environmentId,
      input: { projectId, expectedRevision: 1, defaults: [] },
    });
    expect(yield* Effect.flip(save)).toBe(stale);
    expect((yield* read).routing.rolesRevision).toBe(2);
  }),
);

it.effect(
  "queues duplicate prepares and deletes together without blocking another project or environment",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const events: string[] = [];
      const { runtime, registry } = yield* setup((id) => ({
        [WS_METHODS.executionPlansCheck]: () => Effect.succeed({ rolesRevision: 1 }),
        [WS_METHODS.executionPlansPrepare]: () =>
          Effect.gen(function* () {
            events.push("prepare");
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            events.push("settled");
            return { plan: null, diagnostics: [] };
          }),
        [WS_METHODS.executionPlansDelete]: (input: { projectId: ProjectId }) => {
          events.push(`${id}/${input.projectId}`);
          return Effect.succeed({ deleted: true });
        },
      }));
      const check = yield* checkExecutionPlanBindingsCommand(runtime).run(registry, {
        environmentId,
        input: { projectId, source: prepareInput.source },
      });
      expect(check.rolesRevision).toBe(prepareInput.expectedRolesRevision);
      const prepare = prepareExecutionPlanCommand(runtime).run(registry, {
        environmentId,
        input: prepareInput,
      });
      const remove = (id: EnvironmentId, project: ProjectId) =>
        deletePreparedExecutionPlanCommand(runtime).run(registry, {
          environmentId: id,
          input: { projectId: project, planId },
        });
      const first = yield* Effect.forkChild(prepare);
      yield* Deferred.await(started);
      const duplicate = yield* Effect.forkChild(prepare, { startImmediately: true });
      const deletion = yield* Effect.forkChild(remove(environmentId, projectId), {
        startImmediately: true,
      });
      yield* remove(remote, projectId);
      yield* remove(environmentId, other);
      expect(events).toEqual(["prepare", "remote/project", "local/other"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(duplicate);
      yield* Fiber.join(deletion);
      expect(events.slice(3)).toEqual(["settled", "prepare", "settled", "local/project"]);
    }),
);

it("requires an explicit executionPlansV1 capability", () => {
  expect(hasExecutionPlansCapability(undefined)).toBe(false);
  expect(hasExecutionPlansCapability(null)).toBe(false);
  expect(hasExecutionPlansCapability({})).toBe(false);
  expect(hasExecutionPlansCapability({ executionPlansV1: false })).toBe(false);
  expect(hasExecutionPlansCapability({ executionPlansV1: true })).toBe(true);
});
