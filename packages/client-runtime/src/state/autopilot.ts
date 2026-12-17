import {
  WS_METHODS,
  type AutopilotMember,
  type AutopilotReviewUpdate,
  type AutopilotSnapshot,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, type M } from "gt-i18n";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function autopilotShiftStatusLabel(status: AutopilotSnapshot["status"], m: M) {
  switch (status) {
    case "running":
      return m(msg("Running"));
    case "paused":
      return m(msg("Paused"));
    case "draining":
      return m(msg("Stopping…"));
    case "finished":
      return m(msg("Finished"));
  }
}

export function autopilotMemberStatusLabel(status: AutopilotMember["status"], m: M) {
  switch (status) {
    case "ready":
      return m(msg("Queued"));
    case "running":
      return m(msg("Running"));
    case "waiting":
      return m(msg("Waiting"));
    case "done":
      return m(msg("Done"));
    case "blocked":
      return m(msg("Blocked"));
    case "stopped":
      return m(msg("Stopped"));
  }
}

export function createAutopilotAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  configs: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>,
) {
  const review = createEnvironmentRpcCommand(runtime, {
    label: "autopilot:review",
    tag: WS_METHODS.autopilotReview,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
    },
  });
  const updates = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "autopilot:reviewSubscribe",
    tag: WS_METHODS.autopilotReviewSubscribe,
    idleTtlMs: 0,
    transform: (stream) =>
      stream.pipe(
        Stream.scan(
          (): AutopilotReviewUpdate | null => null,
          (prior, update) => {
            if (!update || !update.offset || update.reviewId !== prior?.reviewId) return update;
            return {
              ...update,
              rows: update.rows.length ? [...prior.rows, ...update.rows] : prior.rows,
            };
          },
        ),
      ),
  });
  const reviewState = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (!get(state(environmentId))?.canReview) return null;
      const result = get(updates({ environmentId, input: {} }));
      return AsyncResult.isSuccess(result) ? result.value : undefined;
    }),
  );
  const start = createEnvironmentRpcCommand(runtime, {
    label: "autopilot:start",
    tag: WS_METHODS.autopilotStart,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
    },
  });
  const control = createEnvironmentRpcCommand(runtime, {
    label: "autopilot:control",
    tag: WS_METHODS.autopilotControl,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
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
        canAdd: config.autopilotWorkspace === true,
        canReview: config.autopilotWorkspace === true && get(review.permissionAtom(environmentId)),
        snapshot: AsyncResult.isSuccess(result) ? result.value : undefined,
      };
    }),
  );
  return { start, control, review, reviewState, state };
}
