import type { ManagedPolicySummary } from "@t3tools/contracts";
import * as RelayTracing from "@t3tools/shared/relayTracing";

export const layerNoop = RelayTracing.layerNoop;
export const allowedFor = (
  _env: Readonly<Record<string, string | undefined>>,
  _policy: ManagedPolicySummary | undefined,
) => false;

export const layerHeadlessRelayClient = layerNoop;
