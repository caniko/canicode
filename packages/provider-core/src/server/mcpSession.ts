import type {
  EnvironmentId,
  ProviderInstanceId,
  ResolvedMcpServer,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

/**
 * Sent by MCP clients that cannot defer tools themselves. `"deferred"` lists a core set plus
 * `tool_search` (for clients that reload on `notifications/tools/list_changed`); `"deferred-proxy"`
 * keeps a fixed core set plus `tool_search` (with schemas) and `tool_call` (for clients that
 * freeze their toolbox per turn).
 */
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";

export type McpToolExposureMode = "deferred" | "deferred-proxy";

export const OPERATOR_REQUEST_CREATE_ENDPOINT_ENV = "CANICODE_OPERATOR_REQUEST_CREATE_ENDPOINT";
export const OPERATOR_REQUEST_CREATE_AUTHORIZATION_ENV =
  "CANICODE_OPERATOR_REQUEST_CREATE_AUTHORIZATION";

export function isBridgeCredentialVariable(name: string) {
  const key = name.toUpperCase();
  return (
    key.startsWith("T3_ACP_MCP_") ||
    key === OPERATOR_REQUEST_CREATE_ENDPOINT_ENV ||
    key === OPERATOR_REQUEST_CREATE_AUTHORIZATION_ENV ||
    key === "T3_ANTIGRAVITY_TRUSTED_POOL_PROXY_URL"
  );
}

export function isReservedBridgeVariable(name: string) {
  const key = name.toUpperCase();
  return key === "T3CODE_THREAD_ID" || key === "CANICODE_HOME" || isBridgeCredentialVariable(key);
}

export interface OperatorRequestCreateBridge {
  readonly runId: RunId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
}

export function operatorRequestCreateEnvironment(
  bridge: OperatorRequestCreateBridge | undefined,
): Readonly<Record<string, string>> {
  return bridge === undefined
    ? {}
    : {
        [OPERATOR_REQUEST_CREATE_ENDPOINT_ENV]: bridge.endpoint,
        [OPERATOR_REQUEST_CREATE_AUTHORIZATION_ENV]: bridge.authorizationHeader,
      };
}

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" ? trimmed : undefined;
}

/**
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. Adapters add the servers next to `t3-code` and hide
 * the skills where their provider can.
 */
export interface McpProviderSessionTools {
  /** Enabled servers with secrets materialized, sorted by name. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /**
   * Changes whenever `servers` or `disabledSkills` do, without exposing a
   * secret. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly wrappedAuthorizationHeader?: string;
  readonly operatorRequestCreate?: OperatorRequestCreateBridge;
  /** Bind a live process's create-only grant, or issue one for a new process. */
  readonly bindOperatorRequestCreate?: (
    runId: RunId,
    liveGrant?: OperatorRequestCreateBridge,
  ) => Effect.Effect<OperatorRequestCreateBridge | undefined>;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly scopedCoordinator?: true;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task this thread started will wake it with its result. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  /**
   * Labs MCP gateway: whether T3 must sign this routed server in again before it can serve it.
   * Its failed startup then gets a Sign in card, which a plain gateway refusal never shows.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
}

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}
