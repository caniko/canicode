import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ProviderOptionDescriptor } from "./model.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const AcpRegistryAgentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/),
);

const ACP_REGISTRY_CDN_HOSTNAME = "cdn.agentclientprotocol.com";
const ACP_REGISTRY_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
// Local registry overlays inline their icon; 512 KiB of SVG base64-encodes to ~700k characters.
export const ACP_REGISTRY_ICON_MAX_LENGTH = 700_000;
const SVG_DATA_URL_PATTERN = /^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+={0,2}$/;
export const AcpRegistryIconDataUrl = Schema.optionalKey(
  Schema.NullOr(
    Schema.String.check(
      Schema.isMaxLength(ACP_REGISTRY_ICON_MAX_LENGTH),
      Schema.isPattern(SVG_DATA_URL_PATTERN),
    ),
  ),
);

export function officialAcpRegistryIconUrlForAgentId(
  agentId: string | null | undefined,
): string | null {
  if (agentId === null || agentId === undefined || !ACP_REGISTRY_AGENT_ID_PATTERN.test(agentId)) {
    return null;
  }
  return `https://${ACP_REGISTRY_CDN_HOSTNAME}/registry/v1/latest/${agentId}.svg`;
}

export function normalizeAcpRegistryIconDataUrl(icon: string | null | undefined): string | null {
  return icon && icon.length <= ACP_REGISTRY_ICON_MAX_LENGTH && SVG_DATA_URL_PATTERN.test(icon)
    ? icon
    : null;
}

export function resolveOfficialAcpRegistryIconUrl(icon: string | null | undefined): string | null {
  if (!icon) return null;
  try {
    const url = new URL(icon);
    if (
      url.protocol !== "https:" ||
      url.hostname !== ACP_REGISTRY_CDN_HOSTNAME ||
      url.port !== "" ||
      url.username !== "" ||
      url.password !== ""
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export const AcpRegistryDistribution = Schema.Literals(["binary", "npx", "uvx"]);
export type AcpRegistryDistribution = typeof AcpRegistryDistribution.Type;

export const AcpRegistryIntegrity = Schema.Literals(["sha256", "registry"]);
export type AcpRegistryIntegrity = typeof AcpRegistryIntegrity.Type;

export const ACP_REGISTRY_MAX_AGENTS = 512;
export const ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH = 120;

export const AcpRegistrySearchInput = Schema.Struct({
  query: TrimmedString.check(Schema.isMaxLength(ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH)),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: ACP_REGISTRY_MAX_AGENTS })),
  ),
});
export type AcpRegistrySearchInput = typeof AcpRegistrySearchInput.Type;

const AcpRegistryUrl = Schema.String.check(Schema.isMaxLength(2_048));

export const AcpRegistrySearchAgent = Schema.Struct({
  id: AcpRegistryAgentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  version: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  description: Schema.String.check(Schema.isMaxLength(1_024)),
  authors: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(16)),
  license: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  website: Schema.NullOr(AcpRegistryUrl),
  repository: Schema.NullOr(AcpRegistryUrl),
  icon: Schema.NullOr(AcpRegistryUrl),
  iconDataUrl: AcpRegistryIconDataUrl,
  distribution: AcpRegistryDistribution,
  integrity: AcpRegistryIntegrity,
});
export type AcpRegistrySearchAgent = typeof AcpRegistrySearchAgent.Type;

export const AcpRegistrySearchResult = Schema.Struct({
  agents: Schema.Array(AcpRegistrySearchAgent).check(Schema.isMaxLength(ACP_REGISTRY_MAX_AGENTS)),
});
export type AcpRegistrySearchResult = typeof AcpRegistrySearchResult.Type;

export const AcpRegistryPrepareInput = Schema.Struct({
  agentId: AcpRegistryAgentId,
});
export type AcpRegistryPrepareInput = typeof AcpRegistryPrepareInput.Type;

export const AcpRegistryPrepareResult = Schema.Struct({
  agentId: AcpRegistryAgentId,
  version: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  distribution: AcpRegistryDistribution,
  prepared: Schema.Literal(true),
});
export type AcpRegistryPrepareResult = typeof AcpRegistryPrepareResult.Type;

export const AcpRegistryManagedBinaryUninstallInput = Schema.Struct({
  agentId: AcpRegistryAgentId,
});
export type AcpRegistryManagedBinaryUninstallInput =
  typeof AcpRegistryManagedBinaryUninstallInput.Type;

export const AcpRegistryManagedBinaryUninstallResult = Schema.Struct({
  agentId: AcpRegistryAgentId,
  removed: Schema.Boolean,
});
export type AcpRegistryManagedBinaryUninstallResult =
  typeof AcpRegistryManagedBinaryUninstallResult.Type;

const AcpRegistryProbeText = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const AcpRegistryProbeDescription = Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_024)));

export const AcpRegistryProbeAuthMethod = Schema.Struct({
  id: AcpRegistryProbeText,
  name: AcpRegistryProbeText,
  description: AcpRegistryProbeDescription,
  type: Schema.Literals(["agent", "env_var", "terminal"]),
  command: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_048))),
  envVarNames: Schema.optionalKey(Schema.Array(AcpRegistryProbeText).check(Schema.isMaxLength(16))),
  link: Schema.optionalKey(AcpRegistryUrl),
});
export type AcpRegistryProbeAuthMethod = typeof AcpRegistryProbeAuthMethod.Type;

export const AcpRegistryUrlAuthAction = Schema.Struct({
  elicitationId: AcpRegistryProbeText,
  url: AcpRegistryUrl,
  message: Schema.String.check(Schema.isMaxLength(1_024)),
  createdAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  expiresAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type AcpRegistryUrlAuthAction = typeof AcpRegistryUrlAuthAction.Type;

export const AcpRegistryAcceptUrlAuthInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  elicitationId: AcpRegistryProbeText,
});
export type AcpRegistryAcceptUrlAuthInput = typeof AcpRegistryAcceptUrlAuthInput.Type;

export const AcpRegistryAcceptUrlAuthResult = Schema.Struct({
  accepted: Schema.Boolean,
});
export type AcpRegistryAcceptUrlAuthResult = typeof AcpRegistryAcceptUrlAuthResult.Type;

const AcpRegistrySessionId = TrimmedNonEmptyString.check(Schema.isMaxLength(1_024));
const AcpRegistrySessionPath = NonBlankString.check(Schema.isMaxLength(4_096));

export const AcpRegistrySession = Schema.Struct({
  sessionId: AcpRegistrySessionId,
  cwd: AcpRegistrySessionPath,
  additionalDirectories: Schema.Array(AcpRegistrySessionPath).check(Schema.isMaxLength(32)),
  title: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_024))),
  updatedAt: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  importedThreadId: Schema.NullOr(ThreadId),
  messageCount: Schema.optionalKey(NonNegativeInt),
  projectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  /** The imported thread still lacks the session's history, so importing again copies it. */
  nativeHistoryPending: Schema.optionalKey(Schema.Boolean),
});
export type AcpRegistrySession = typeof AcpRegistrySession.Type;

// ACP cursors are opaque; agents may encode the pages they already returned in them.
export const ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH = 65_536;
export const ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH = 2_048;
const AcpRegistrySessionCursor = Schema.String.check(
  Schema.isMaxLength(ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH),
);

export const AcpRegistryListSessionsInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  cursor: Schema.optionalKey(AcpRegistrySessionCursor),
});
export type AcpRegistryListSessionsInput = typeof AcpRegistryListSessionsInput.Type;

export const AcpRegistryListAllSessionsInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  cursor: Schema.optionalKey(AcpRegistrySessionCursor),
});
export type AcpRegistryListAllSessionsInput = typeof AcpRegistryListAllSessionsInput.Type;

export const AcpRegistryListSessionsResult = Schema.Struct({
  sessions: Schema.Array(AcpRegistrySession).check(Schema.isMaxLength(256)),
  // Clients built before `longNextCursor` reject a longer `nextCursor`, so it carries those instead.
  nextCursor: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH)),
  ),
  longNextCursor: Schema.optionalKey(AcpRegistrySessionCursor),
  canLoad: Schema.Boolean,
  canResume: Schema.Boolean,
  canDelete: Schema.Boolean,
});
export type AcpRegistryListSessionsResult = typeof AcpRegistryListSessionsResult.Type;

export const AcpRegistryImportSessionInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  sessionId: AcpRegistrySessionId,
  title: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(1_024)))),
  updatedAt: Schema.optionalKey(
    Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  ),
});
export type AcpRegistryImportSessionInput = typeof AcpRegistryImportSessionInput.Type;

export const AcpRegistryImportSessionResult = Schema.Struct({
  threadId: ThreadId,
  imported: Schema.Boolean,
});
export type AcpRegistryImportSessionResult = typeof AcpRegistryImportSessionResult.Type;

export const AcpRegistryDeleteSessionInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  sessionId: AcpRegistrySessionId,
});
export type AcpRegistryDeleteSessionInput = typeof AcpRegistryDeleteSessionInput.Type;

export const AcpRegistryDeleteSessionResult = Schema.Struct({ deleted: Schema.Literal(true) });
export type AcpRegistryDeleteSessionResult = typeof AcpRegistryDeleteSessionResult.Type;

const AcpRegistryProviderId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const AcpRegistryProviderProtocol = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

export const AcpRegistryConfigurableProvider = Schema.Struct({
  providerId: AcpRegistryProviderId,
  supported: Schema.Array(AcpRegistryProviderProtocol).check(Schema.isMaxLength(16)),
  required: Schema.Boolean,
  current: Schema.NullOr(
    Schema.Struct({
      apiType: AcpRegistryProviderProtocol,
      baseUrl: AcpRegistryUrl,
    }),
  ),
});
export type AcpRegistryConfigurableProvider = typeof AcpRegistryConfigurableProvider.Type;

export const AcpRegistryListProvidersInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
});
export type AcpRegistryListProvidersInput = typeof AcpRegistryListProvidersInput.Type;

export const AcpRegistryListProvidersResult = Schema.Struct({
  providers: Schema.Array(AcpRegistryConfigurableProvider).check(Schema.isMaxLength(64)),
});
export type AcpRegistryListProvidersResult = typeof AcpRegistryListProvidersResult.Type;

export const AcpRegistrySetProviderInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  providerId: AcpRegistryProviderId,
  apiType: AcpRegistryProviderProtocol,
  baseUrl: AcpRegistryUrl,
  // Write-only secrets. Provider list responses intentionally cannot carry headers.
  headers: Schema.optionalKey(
    Schema.Record(
      TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
      Schema.String.check(Schema.isMaxLength(8_192)),
    ),
  ),
});
export type AcpRegistrySetProviderInput = typeof AcpRegistrySetProviderInput.Type;

export const AcpRegistrySetProviderResult = Schema.Struct({ configured: Schema.Literal(true) });
export type AcpRegistrySetProviderResult = typeof AcpRegistrySetProviderResult.Type;

export const AcpRegistryNativeProject = Schema.Struct({
  cwd: AcpRegistrySessionPath,
  sessionCount: NonNegativeInt,
  lastActivityAt: Schema.NullOr(IsoDateTime),
  lastTitle: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_024))),
});
export type AcpRegistryNativeProject = typeof AcpRegistryNativeProject.Type;

export const AcpRegistryListProjectsInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type AcpRegistryListProjectsInput = typeof AcpRegistryListProjectsInput.Type;

export const AcpRegistryListProjectsResult = Schema.Struct({
  projects: Schema.Array(AcpRegistryNativeProject).check(Schema.isMaxLength(200)),
});
export type AcpRegistryListProjectsResult = typeof AcpRegistryListProjectsResult.Type;

export const AcpRegistryExtension = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  kind: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  displayName: Schema.String.check(Schema.isMaxLength(256)),
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_024))),
  sourceProvider: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  sourceName: Schema.String.check(Schema.isMaxLength(256)),
  sourceLevel: Schema.Literals(["user", "project", "native"]),
  state: Schema.Literals(["active", "disabled", "shadowed"]),
  disabledReason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  shadowedBy: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
});
export type AcpRegistryExtension = typeof AcpRegistryExtension.Type;

export const AcpRegistryListExtensionsInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
});
export type AcpRegistryListExtensionsInput = typeof AcpRegistryListExtensionsInput.Type;

export const AcpRegistryListExtensionsResult = Schema.Struct({
  extensions: Schema.Array(AcpRegistryExtension).check(Schema.isMaxLength(500)),
});
export type AcpRegistryListExtensionsResult = typeof AcpRegistryListExtensionsResult.Type;

export const AcpRegistrySetExtensionSourceInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  providerId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  enabled: Schema.Boolean,
});
export type AcpRegistrySetExtensionSourceInput = typeof AcpRegistrySetExtensionSourceInput.Type;

export const AcpRegistrySetExtensionSourceResult = Schema.Struct({ enabled: Schema.Boolean });
export type AcpRegistrySetExtensionSourceResult = typeof AcpRegistrySetExtensionSourceResult.Type;

export const AcpRegistryDisableProviderInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  providerId: AcpRegistryProviderId,
});
export type AcpRegistryDisableProviderInput = typeof AcpRegistryDisableProviderInput.Type;

export const AcpRegistryDisableProviderResult = Schema.Struct({ disabled: Schema.Literal(true) });
export type AcpRegistryDisableProviderResult = typeof AcpRegistryDisableProviderResult.Type;

export const AcpRegistryLogoutInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type AcpRegistryLogoutInput = typeof AcpRegistryLogoutInput.Type;

export const AcpRegistryLogoutResult = Schema.Struct({
  loggedOut: Schema.Literal(true),
});
export type AcpRegistryLogoutResult = typeof AcpRegistryLogoutResult.Type;

const OmpLoginProviderId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
);
const OmpLoginFlowId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

/**
 * How a sign-in reaches the user. `device_code` finishes on approval from any device;
 * `localhost_redirect` returns to `localhost:<port>` on the browser's machine; `app_redirect` to
 * an installed app; `browser_poll` needs no redirect. Absent: an API key, or not recorded.
 */
export const OmpLoginProviderFlow = Schema.Literals([
  "device_code",
  "localhost_redirect",
  "app_redirect",
  "browser_poll",
]);
export type OmpLoginProviderFlow = typeof OmpLoginProviderFlow.Type;

/** One credential Oh My Pi stores for a provider; a provider can hold several. */
export const OmpLoginAccount = Schema.Struct({
  // Oh My Pi's id for the stored credential, unique across providers.
  credentialId: NonNegativeInt,
  email: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(320))),
  // What Oh My Pi calls the account when it has no email, or the plan or org beside one.
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  type: Schema.String.check(Schema.isMaxLength(32)),
  // The credential Oh My Pi uses first for this provider.
  active: Schema.Boolean,
});
export type OmpLoginAccount = typeof OmpLoginAccount.Type;

export const OmpLoginProvider = Schema.Struct({
  providerId: OmpLoginProviderId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  authenticated: Schema.Boolean,
  flow: Schema.optionalKey(OmpLoginProviderFlow),
  // Another way to sign in to the same service: this entry's `providerId` is a variant of the
  // service `variantOf` names, so clients offer one service with several ways in.
  variantOf: Schema.optionalKey(OmpLoginProviderId),
  // The stored credentials of a signed-in provider. Variants can list the same credential.
  accounts: Schema.optionalKey(Schema.Array(OmpLoginAccount).check(Schema.isMaxLength(64))),
});
export type OmpLoginProvider = typeof OmpLoginProvider.Type;

export const OmpLoginListProvidersInput = Schema.Struct({ instanceId: ProviderInstanceId });
export type OmpLoginListProvidersInput = typeof OmpLoginListProvidersInput.Type;

export const OmpLoginListProvidersResult = Schema.Struct({
  providers: Schema.Array(OmpLoginProvider).check(Schema.isMaxLength(128)),
});
export type OmpLoginListProvidersResult = typeof OmpLoginListProvidersResult.Type;

export const OmpLoginPrompt = Schema.Struct({
  id: OmpLoginFlowId,
  message: Schema.String.check(Schema.isMaxLength(1_024)),
  // Masked by clients: API keys and tokens.
  secret: Schema.Boolean,
});
export type OmpLoginPrompt = typeof OmpLoginPrompt.Type;

export const OmpLoginFlowKind = Schema.Literals(["oauth", "device_code", "api_key"]);
export type OmpLoginFlowKind = typeof OmpLoginFlowKind.Type;

export const OmpLoginState = Schema.Struct({
  instanceId: ProviderInstanceId,
  phase: Schema.Literals(["idle", "starting", "waiting", "succeeded", "failed", "cancelled"]),
  flowId: Schema.NullOr(OmpLoginFlowId),
  providerId: Schema.NullOr(OmpLoginProviderId),
  // What the flow asks of the user. `oauth` opens `authorizationUrl` and may take a pasted
  // redirect URL or code; `device_code` shows `userCode` beside the URL; `api_key` takes a pasted
  // key and `authorizationUrl` is only the provider's dashboard.
  kind: Schema.NullOr(OmpLoginFlowKind),
  authorizationUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(16_384))),
  userCode: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  instructions: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_048))),
  progress: Schema.NullOr(Schema.String.check(Schema.isMaxLength(512))),
  prompt: Schema.NullOr(OmpLoginPrompt),
  message: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_024))),
});
export type OmpLoginState = typeof OmpLoginState.Type;

export const OmpLoginStartInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  providerId: OmpLoginProviderId,
});
export type OmpLoginStartInput = typeof OmpLoginStartInput.Type;

export const OmpLoginRespondInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  flowId: OmpLoginFlowId,
  promptId: OmpLoginFlowId,
  // Write-only: pasted codes, redirect URLs and API keys never appear in state.
  value: Schema.String.check(Schema.isMaxLength(16_384)),
});
export type OmpLoginRespondInput = typeof OmpLoginRespondInput.Type;

export const OmpLoginCancelInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  flowId: OmpLoginFlowId,
});
export type OmpLoginCancelInput = typeof OmpLoginCancelInput.Type;

export const OmpLoginSubscribeInput = Schema.Struct({ instanceId: ProviderInstanceId });
export type OmpLoginSubscribeInput = typeof OmpLoginSubscribeInput.Type;

export const OmpLoginSignOutInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  providerId: OmpLoginProviderId,
  // One account to remove; absent removes every account of the provider.
  credentialId: Schema.optionalKey(NonNegativeInt),
});
export type OmpLoginSignOutInput = typeof OmpLoginSignOutInput.Type;

export const OmpLoginSignOutResult = Schema.Struct({
  removed: NonNegativeInt,
  // Auth that still applies after sign-out, such as an environment variable.
  remainingSource: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
});
export type OmpLoginSignOutResult = typeof OmpLoginSignOutResult.Type;

export const OmpLoginImportCredentialsInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  // Write-only: the output of `omp auth export` on the user's computer, API keys and OAuth
  // refresh tokens included. Passed to `omp auth import -`; never stored, logged or traced.
  credentials: Schema.String.check(Schema.isMaxLength(1_000_000)),
});
export type OmpLoginImportCredentialsInput = typeof OmpLoginImportCredentialsInput.Type;

export const OmpLoginImportCredentialsResult = Schema.Struct({
  imported: NonNegativeInt,
  providerIds: Schema.Array(OmpLoginProviderId).check(Schema.isMaxLength(128)),
});
export type OmpLoginImportCredentialsResult = typeof OmpLoginImportCredentialsResult.Type;

export const AcpRegistryProbeModel = Schema.Struct({
  id: AcpRegistryProbeText,
  name: AcpRegistryProbeText,
  description: AcpRegistryProbeDescription,
  // The reasoning control the agent advertises for this model; null when it has none.
  reasoningEffort: Schema.optionalKey(Schema.NullOr(ProviderOptionDescriptor)),
});
export type AcpRegistryProbeModel = typeof AcpRegistryProbeModel.Type;

export const AcpRegistryProbeResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  // `ready` requires a disposable ACP session/new probe, not passive auth detection.
  ready: Schema.Literal(true),
  icon: Schema.NullOr(AcpRegistryUrl),
  iconDataUrl: AcpRegistryIconDataUrl,
  agentVersion: Schema.optionalKey(AcpRegistryProbeText),
  authMethods: Schema.Array(AcpRegistryProbeAuthMethod).check(Schema.isMaxLength(32)),
  models: Schema.Array(AcpRegistryProbeModel).check(Schema.isMaxLength(256)),
  currentModelId: Schema.NullOr(AcpRegistryProbeText),
  configOptions: Schema.Array(ProviderOptionDescriptor).check(Schema.isMaxLength(16)),
  // configOptions ids that describe only the current model (ACP thought_level / model_config).
  modelOptionIds: Schema.optionalKey(
    Schema.Array(AcpRegistryProbeText).check(Schema.isMaxLength(16)),
  ),
  sessionManagement: Schema.Struct({
    canList: Schema.Boolean,
    canLoad: Schema.Boolean,
    canResume: Schema.Boolean,
    canLogout: Schema.Boolean,
    canDelete: Schema.Boolean,
    canConfigureProviders: Schema.Boolean,
  }).pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        canList: false,
        canLoad: false,
        canResume: false,
        canLogout: false,
        canDelete: false,
        canConfigureProviders: false,
      }),
    ),
  ),
});
export type AcpRegistryProbeResult = typeof AcpRegistryProbeResult.Type;

export const AcpRegistryOperationErrorReason = Schema.Literals([
  "agent_not_configured",
  "agent_not_found",
  "archive_invalid",
  "authentication_failed",
  "checksum_mismatch",
  "download_failed",
  "install_failed",
  "instance_not_found",
  "logout_unsupported",
  "logout_failed",
  "probe_failed",
  "project_not_found",
  "registry_unavailable",
  "runner_unavailable",
  "session_import_failed",
  "session_delete_unsupported",
  "session_delete_failed",
  "session_list_unsupported",
  "session_resume_unsupported",
  "providers_unsupported",
  "providers_list_failed",
  "provider_configuration_failed",
  "unsupported_distribution",
  "unsupported_platform",
  "projects_unsupported",
  "projects_list_failed",
  "extensions_unsupported",
  "extensions_list_failed",
  "extension_toggle_failed",
  "login_unsupported",
  "login_list_failed",
  "login_failed",
  "login_stale_flow",
  "login_sign_out_failed",
  "login_import_failed",
  "mcp_unsupported",
  "mcp_failed",
  "mcp_auth_stale_flow",
]);
export type AcpRegistryOperationErrorReason = typeof AcpRegistryOperationErrorReason.Type;

export class AcpRegistryOperationError extends Schema.TaggedError<AcpRegistryOperationError>()(
  "AcpRegistryOperationError",
  {
    reason: AcpRegistryOperationErrorReason,
    message: Schema.String,
    authMethods: Schema.optionalKey(
      Schema.Array(AcpRegistryProbeAuthMethod).check(Schema.isMaxLength(32)),
    ),
    authAction: Schema.optionalKey(AcpRegistryUrlAuthAction),
    /** The T3 thread that owns the native session when only its history copy failed. */
    threadId: Schema.optionalKey(ThreadId),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {}
