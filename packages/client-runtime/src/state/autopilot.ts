import { WS_METHODS, type EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createAutopilotAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  configs: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
) {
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
        snapshot: AsyncResult.isSuccess(result) ? result.value : undefined,
      };
    }),
  );
  const reports = Atom.make((get) =>
    [...get(configs).keys()].flatMap((id) => {
      const server = get(state(id));
      return server?.snapshot ? [{ ...server, snapshot: server.snapshot }] : [];
    }),
  );
  return { start, control, state, reports };
}
