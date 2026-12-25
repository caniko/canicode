import {
  type EnvironmentId,
  type OperatorRequestListPendingInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { requestGuarded } from "../rpc/client.ts";
import { type BankedResetHost, watchBankedResetPrompts } from "./bankedResetPrompts.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  provideCommandPermissions,
  runAtomCommand,
} from "./runtime.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

export function createOperatorRequestEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  pendingOptions: { readonly refreshIntervalMs?: number; readonly idleTtlMs?: number } = {},
) {
  const revision = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));
  const listPending = createEnvironmentQueryAtomFamily(runtime, {
    ...pendingOptions,
    label: "environment-data:operator-requests:list-pending",
    execute: (input: OperatorRequestListPendingInput) =>
      Effect.flatMap(AtomRegistry.AtomRegistry, (registry) =>
        requestGuarded(WS_METHODS.operatorRequestsListPending, input).pipe(
          provideCommandPermissions(runtime, registry),
        ),
      ),
    refreshTrigger: ({ environmentId }) => revision(environmentId),
  });
  const onSuccess = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    Effect.sync(() => {
      const atom = revision(environmentId);
      registry.set(atom, registry.get(atom) + 1);
    });
  return {
    listPending,
    answer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:operator-requests:answer",
      tag: WS_METHODS.operatorRequestsAnswer,
      onSuccess,
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:operator-requests:cancel",
      tag: WS_METHODS.operatorRequestsCancel,
      onSuccess,
    }),
    launchDesktop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:operator-requests:launch-desktop",
      tag: WS_METHODS.operatorRequestsLaunchDesktop,
    }),
    getPreviewUrl: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:operator-requests:get-preview-url",
      tag: WS_METHODS.operatorRequestsGetPreviewUrl,
    }),
  };
}

/** Native clients have no operator inbox. Watch once per app, never once per thread. */
export function installBankedResetPrompts<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  host: BankedResetHost,
) {
  const requests = createOperatorRequestEnvironmentAtoms(runtime, {
    refreshIntervalMs: 15_000,
    idleTtlMs: 0,
  });
  return watchBankedResetPrompts(host, {
    session: createEnvironmentSessionAtoms(runtime).sessionStateValueAtom,
    pending: (environmentId) => requests.listPending({ environmentId, input: { kind: "custom" } }),
    answer: async (environmentId, input) => {
      const result = await runAtomCommand(
        host.registry,
        requests.answer,
        { environmentId, input },
        { reportFailure: false },
      );
      return result._tag === "Success";
    },
  });
}
