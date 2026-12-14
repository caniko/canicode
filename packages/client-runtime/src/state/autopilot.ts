import {
  WS_METHODS,
  type AutopilotSuggestion,
  type EnvironmentId,
  type ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { runStreamGuarded } from "../rpc/client.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createRuntimeCommand,
  provideCommandPermissions,
  runStreamInEnvironment,
} from "./runtime.ts";

export function createAutopilotAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  configs: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
) {
  const permissions = createCommandPermissions(runtime, WS_METHODS.autopilotReview);
  const review = createRuntimeCommand(runtime, {
    label: "autopilot:review",
    execute: (
      {
        environmentId,
        threadId,
        onSuggestion,
      }: {
        environmentId: EnvironmentId;
        threadId: ThreadId;
        onSuggestion: (row: AutopilotSuggestion) => void;
      },
      registry,
    ) =>
      runStreamInEnvironment(
        environmentId,
        runStreamGuarded(WS_METHODS.autopilotReview, { threadId }),
      ).pipe(
        Stream.runForEach((row) => Effect.sync(() => onSuggestion(row))),
        provideCommandPermissions(runtime, registry),
      ),
  });
  const start = createEnvironmentRpcCommand(runtime, {
    label: "autopilot:start",
    tag: WS_METHODS.autopilotStart,
    concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
  });
  const control = createEnvironmentRpcCommand(runtime, {
    label: "autopilot:control",
    tag: WS_METHODS.autopilotControl,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, input.shiftId, input.action]),
    },
  });
  const subscribe = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "autopilot:subscribe",
    tag: WS_METHODS.autopilotSubscribe,
    idleTtlMs: 0,
  });
  const state = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const config = get(configs).get(environmentId);
      if (!config?.autopilot) return null;
      const result = get(subscribe({ environmentId, input: {} }));
      return {
        environmentId,
        label: config.environment.label,
        canOperate: get(start.permissionAtom(environmentId)),
        canReview:
          config.autopilotReview === true && get(permissions.permissionAtom(environmentId)),
        snapshot: AsyncResult.isSuccess(result) ? result.value : undefined,
      };
    }),
  );
  return { start, control, review, state };
}
