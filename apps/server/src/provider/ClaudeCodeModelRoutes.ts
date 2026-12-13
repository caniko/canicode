// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import {
  type ModelInfo as ClaudeModelInfo,
  type SettingSource,
  type Settings as ClaudeSdkSettings,
} from "@anthropic-ai/claude-agent-sdk";
import {
  preflightClaudeSettingsSources,
  resolveClaudeSettingsOffMainThread,
} from "./ClaudeSettingsResolver.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import {
  anchorResolvedExecutablePath,
  readBoundedRegularFileDetailed,
} from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { claudeLocalSettingsDirectory, isCwdDependentClaudePath } from "./Drivers/ClaudeHome.ts";
import {
  applyClaudeReportedModelVariants,
  collectClaudeDecoratedModelVariants,
  type ClaudeModelCatalog,
  resolveClaudeCatalogModelForReportedId,
} from "./ClaudeModelCatalog.ts";

const MODEL_ROUTING_ENV_EXACT = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AWS_BASE_URL",
  "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH",
  "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH",
  "CLAUDE_CODE_SKIP_MANTLE_AUTH",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "VERTEX_REGION",
]);

const MODEL_ROUTING_ENV_PREFIXES = [
  "CLAUDE_CODE_USE_",
  "CLAUDE_CODE_BEDROCK_",
  "CLOUD_ML_",
  "VERTEX_REGION_",
  "ANTHROPIC_BEDROCK_",
  "ANTHROPIC_VERTEX_",
  "ANTHROPIC_DEFAULT_",
  "ANTHROPIC_CUSTOM_MODEL_",
  "BEDROCK_",
  "AWS_BEDROCK_",
];

const AWS_PROFILE_REGION_VARS = new Set(["AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_CONFIG_FILE"]);

const CLOUD_BACKEND_FLAG_VARS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_MANTLE",
] as const;

const GATEWAY_OVERRIDE_VARS = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AWS_BASE_URL",
  "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE",
]);

const WORKSPACE_ROUTE_CACHE_CAP = 32;
const WORKSPACE_ROUTE_SUCCESS_TTL_MS = 5 * 60_000;
const WORKSPACE_ROUTE_FAILURE_TTL_MS = 60_000;

const MODEL_AUTH_ENV_EXACT = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_AWS_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
  "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "AWS_EC2_METADATA_DISABLED",
  "AWS_STS_REGIONAL_ENDPOINTS",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "CLOUDSDK_CONFIG",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_FEDERATED_TOKEN_FILE",
  "CLAUDE_CONFIG_DIR",
  "HOME",
  "USERPROFILE",
]);

const MODEL_AUTH_ENV_PREFIXES = ["CLAUDE_CODE_OAUTH_"];
const MODEL_AUTH_TOKEN_SUFFIX =
  /^(?:ANTHROPIC|CLAUDE_CODE)_[A-Z0-9_]*(?:_API_KEY|_AUTH_TOKEN|_ACCESS_TOKEN|_BEARER_TOKEN)$/;
// S295: Credential and profile path env vars whose relative values depend on the active cwd.
const MODEL_AUTH_PATH_VARS = new Set([
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  "AZURE_FEDERATED_TOKEN_FILE",
  "CLOUDSDK_CONFIG",
  "CLAUDE_CONFIG_DIR",
  "HOME",
  "USERPROFILE",
]);

function resolveCwdDependentEnvValue(
  canonicalName: string,
  value: string,
  isWindows: boolean,
  cwd: string | null | undefined,
): string {
  if (!MODEL_AUTH_PATH_VARS.has(canonicalName)) return value;
  const trimmed = value.trim();
  if (!isCwdDependentClaudePath(trimmed, isWindows)) return value;
  const baseCwd = cwd ?? process.cwd();
  if (isWindows) {
    return anchorResolvedExecutablePath(trimmed, "win32", baseCwd);
  }
  // S368: On POSIX, lexical `path.posix.resolve` folds `symlink/..` into the parent of `symlink`
  // rather than the symlink target's parent, which can alias different AWS/GCP credential files.
  // Preserve the raw base+relative pair whenever any `..` segment is present.
  if (trimmed.split("/").includes("..")) {
    const normalizedBase = baseCwd.replace(/\/+$/, "") || "/";
    return `${normalizedBase}\0${trimmed}`;
  }
  return NodePath.posix.resolve(baseCwd, trimmed);
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function claudeModelAuthEnvHash(
  env: Readonly<Record<string, string | undefined>> | undefined,
  isWindows: boolean,
  cwd?: string | null,
): string {
  if (!isPlainRecord(env)) return "none";
  const byName = new Map<string, string>();
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (typeof value !== "string") continue;
    const canonical = isWindows ? key.toUpperCase() : key;
    if (
      !MODEL_AUTH_ENV_EXACT.has(canonical) &&
      !MODEL_AUTH_ENV_PREFIXES.some((prefix) => canonical.startsWith(prefix)) &&
      !MODEL_AUTH_TOKEN_SUFFIX.test(canonical)
    ) {
      continue;
    }
    if (!byName.has(canonical)) {
      byName.set(canonical, resolveCwdDependentEnvValue(canonical, value, isWindows, cwd));
    }
  }
  if (byName.size === 0) return "none";
  const serialized = JSON.stringify(
    [...byName.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
  );
  return NodeCrypto.createHash("sha256").update(serialized).digest("hex");
}

function isClaudeEnvTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function lookupClaudeRoutingEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  canonicalName: string,
  isWindows: boolean,
): string | undefined {
  if (env === undefined) return undefined;
  if (!isWindows) return env[canonicalName];
  const matched = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === canonicalName);
  return matched === undefined ? undefined : env[matched];
}

function isClaudeCloudBackendEnabled(
  env: Readonly<Record<string, string | undefined>> | undefined,
  isWindows: boolean,
): boolean {
  if (env === undefined) return false;
  for (const key of Object.keys(env).sort()) {
    const canonical = isWindows ? key.toUpperCase() : key;
    if (
      (CLOUD_BACKEND_FLAG_VARS as ReadonlyArray<string>).includes(canonical) &&
      isClaudeEnvTruthy(env[key])
    ) {
      return true;
    }
  }
  return false;
}

function hasClaudeGatewayOverride(
  env: Readonly<Record<string, string | undefined>> | undefined,
  isWindows: boolean,
): boolean {
  if (env === undefined) return false;
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (value === undefined || value.trim().length === 0) continue;
    const canonical = isWindows ? key.toUpperCase() : key;
    if (GATEWAY_OVERRIDE_VARS.has(canonical)) return true;
    if (canonical === "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY" && isClaudeEnvTruthy(value)) {
      return true;
    }
  }
  return false;
}

const CLAUDE_CONTEXT_WINDOW_SUFFIX = /\[\d+[km]\]$/i;

/**
 * Combines decorated cloud routes (Bedrock/Vertex) and exact concrete bundled slug matches from a
 * workspace probe into one slug -> variants map before applying variant constraints, so mixed
 * reports (e.g. a bare decorated `"sonnet"` alias plus an exact `"claude-sonnet-4-6[1m]"`) keep
 * exact per-variant wire IDs and matching context-window budgets without synthesizing unreported IDs.
 */
export function withClaudeWorkspaceModelRoutes(
  base: ClaudeModelCatalog,
  models: ReadonlyArray<ReportedModel>,
): ClaudeModelCatalog {
  const matchedBySlug = collectClaudeDecoratedModelVariants(base, models);
  const concreteBuiltInSlugs = new Set(
    base.models.filter((entry) => entry.model.isCustom !== true).map((entry) => entry.model.slug),
  );
  for (const reported of models) {
    if (reported.value === "default") continue;
    // Require an exact concrete bundled slug (or dated concrete slug like
    // `claude-opus-4-5-20251101`, S292), only stripping known context-window suffixes like
    // `[1m]` / `[200k]`, not arbitrary bracket suffixes or family aliases like `"sonnet"`.
    const rawValue = reported.value.trim();
    const rawCandidate = (reported.resolvedModel ?? reported.value).trim();
    const candidateSuffix =
      CLAUDE_CONTEXT_WINDOW_SUFFIX.exec(rawCandidate)?.[0]?.toLowerCase() ?? "";
    const valueSuffix = CLAUDE_CONTEXT_WINDOW_SUFFIX.exec(rawValue)?.[0]?.toLowerCase() ?? "";
    const candidate = rawCandidate.replace(CLAUDE_CONTEXT_WINDOW_SUFFIX, "").trim();
    let matchedSlug: string | undefined;
    if (concreteBuiltInSlugs.has(candidate)) {
      matchedSlug = candidate;
    } else if (/-\d{8}$/.test(candidate)) {
      const resolved = resolveClaudeCatalogModelForReportedId(base, candidate);
      if (resolved !== undefined && concreteBuiltInSlugs.has(resolved.model.slug)) {
        matchedSlug = resolved.model.slug;
      }
    }
    if (matchedSlug === undefined) continue;
    const baseValue = rawValue.replace(CLAUDE_CONTEXT_WINDOW_SUFFIX, "").trim();
    const reportedSuffix = valueSuffix || candidateSuffix;
    let entry = matchedBySlug.get(matchedSlug);
    if (entry === undefined) {
      entry = { baseValue, suffixes: new Map() };
      matchedBySlug.set(matchedSlug, entry);
    }
    if (!entry.suffixes.has(reportedSuffix)) {
      entry.suffixes.set(reportedSuffix, rawValue);
    }
  }
  return applyClaudeReportedModelVariants(base, matchedBySlug);
}

/**
 * Matches env variables that affect backend, region, or model-id routing. When neither
 * `AWS_REGION` nor `AWS_DEFAULT_REGION` is set explicitly, `AWS_PROFILE` / `AWS_DEFAULT_PROFILE` /
 * `AWS_CONFIG_FILE` can select the Bedrock region (and thus its cross-region prefix), so they are
 * included conditionally while keeping explicit-region `AWS_PROFILE` rotations cache-friendly.
 */
const CLAUDE_SKIP_AUTH_ENV_PATTERN = /^CLAUDE_CODE_SKIP_[A-Z0-9_]+_AUTH$/;

function isClaudeModelRoutingEnvVar(
  canonicalName: string,
  includeAwsProfileRegion: boolean,
): boolean {
  return (
    MODEL_ROUTING_ENV_EXACT.has(canonicalName) ||
    CLAUDE_SKIP_AUTH_ENV_PATTERN.test(canonicalName) ||
    MODEL_ROUTING_ENV_PREFIXES.some((prefix) => canonicalName.startsWith(prefix)) ||
    (includeAwsProfileRegion && AWS_PROFILE_REGION_VARS.has(canonicalName))
  );
}

/** Canonical fingerprint of backend/region/model-id env vars that affect Claude Code model routing. */
export function claudeModelEnvKey(
  env: Readonly<Record<string, string | undefined>> | undefined,
  isWindows = false,
  cwd?: string | null,
): string {
  if (!isPlainRecord(env)) return "[]";
  const entries = Object.keys(env)
    .sort()
    .flatMap((key) => {
      const value = env[key];
      return typeof value !== "string"
        ? []
        : [[isWindows ? key.toUpperCase() : key, value] as const];
    });
  const hasExplicitAwsRegion = entries.some(
    ([canonical, value]) =>
      (canonical === "AWS_REGION" || canonical === "AWS_DEFAULT_REGION") && value.trim().length > 0,
  );
  const byName = new Map<string, string>();
  for (const [canonical, value] of entries) {
    if (!isClaudeModelRoutingEnvVar(canonical, !hasExplicitAwsRegion)) continue;
    if (!byName.has(canonical)) {
      byName.set(canonical, resolveCwdDependentEnvValue(canonical, value, isWindows, cwd));
    }
  }
  return JSON.stringify([...byName.entries()].toSorted(([a], [b]) => a.localeCompare(b)));
}

function hasClaudeSettingsCloudOrGateway(
  settings: ClaudeSdkSettings | undefined,
  isWindows: boolean,
): boolean {
  if (!isPlainRecord(settings)) return false;
  if (
    typeof settings.forceLoginGatewayUrl === "string" &&
    settings.forceLoginGatewayUrl.trim().length > 0
  ) {
    return true;
  }
  if (!isPlainRecord(settings.env)) return false;
  const envRecord: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(settings.env)) {
    if (typeof value === "string") envRecord[key] = value;
  }
  return (
    isClaudeCloudBackendEnabled(envRecord, isWindows) ||
    hasClaudeGatewayOverride(envRecord, isWindows)
  );
}

function hasClaudeAuthHelper(settings: ClaudeSdkSettings | undefined): boolean {
  if (!isPlainRecord(settings)) return false;
  return (
    (typeof settings.apiKeyHelper === "string" && settings.apiKeyHelper.trim().length > 0) ||
    (typeof settings.awsCredentialExport === "string" &&
      settings.awsCredentialExport.trim().length > 0) ||
    (typeof settings.awsAuthRefresh === "string" && settings.awsAuthRefresh.trim().length > 0) ||
    (typeof settings.gcpAuthRefresh === "string" && settings.gcpAuthRefresh.trim().length > 0)
  );
}

/**
 * SHA-256 digest of the entire environment map, used when an arbitrary credential helper
 * (`apiKeyHelper`, `awsCredentialExport`, `awsAuthRefresh`, `gcpAuthRefresh`) is active so any
 * helper-consumed variable change invalidates route reuse without retaining plaintext values.
 */
export function claudeModelFullEnvHash(
  env: Readonly<Record<string, string | undefined>> | undefined,
  isWindows = false,
): string {
  if (!isPlainRecord(env)) return "empty";
  const byName = new Map<string, string>();
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (typeof value !== "string") continue;
    const canonical = isWindows ? key.toUpperCase() : key;
    if (!byName.has(canonical)) byName.set(canonical, value);
  }
  if (byName.size === 0) return "empty";
  const canonicalEntries = [...byName.entries()].toSorted(([a], [b]) => a.localeCompare(b));
  return NodeCrypto.createHash("sha256").update(JSON.stringify(canonicalEntries)).digest("hex");
}

function hasNonEmptySettingsEnv(settings: ClaudeSdkSettings | undefined): boolean {
  if (!isPlainRecord(settings) || !isPlainRecord(settings.env)) return false;
  return Object.values(settings.env).some((value) => typeof value === "string");
}

/**
 * SHA-256 fingerprint of auth- and provider-policy-affecting settings fields (including
 * `apiKeyHelper`, cloud auth helpers, login pins, `allowedProviders`, and auth env entries)
 * without retaining plaintext credentials or helper command strings.
 */
function claudeModelAuthSettingsHash(
  settings: ClaudeSdkSettings,
  isWindows: boolean,
  cwd?: string | null,
): string {
  const envAuthHash = claudeModelAuthEnvHash(settings.env, isWindows, cwd);
  const authFields = [
    settings.apiKeyHelper ?? null,
    settings.awsCredentialExport ?? null,
    settings.awsAuthRefresh ?? null,
    settings.gcpAuthRefresh ?? null,
    settings.forceLoginMethod ?? null,
    settings.forceLoginOrgUUID ?? null,
    settings.forceLoginGatewayUrl ?? null,
    settings.allowedProviders ?? null,
    envAuthHash,
  ];
  if (authFields.every((value) => value === null || value === "none")) return "none";
  return NodeCrypto.createHash("sha256").update(JSON.stringify(authFields)).digest("hex");
}

const HELPER_ENV_DIGEST_MARKER = "\x1f";

/** Equal keys mean Claude Code resolves model ids, auth identity, and policy restrictions the same way under both settings. */
export function claudeModelSettingsKey(
  settings: ClaudeSdkSettings,
  isWindows = false,
  cwd?: string | null,
): string {
  const safeSettings = isPlainRecord(settings) ? settings : {};
  const sortedEntries = (record: unknown) =>
    isPlainRecord(record)
      ? Object.entries(record)
          .filter((entry): entry is [string, string] => typeof entry[1] === "string")
          .toSorted(([a], [b]) => a.localeCompare(b))
      : [];
  // S361: Include `managedSourcesBehavior` (e.g. `first-wins` vs `merge`) before the trailing
  // boolean flags so remote-policy merge-mode changes invalidate cached routes.
  const managedSourcesBehavior =
    (safeSettings as { readonly managedSourcesBehavior?: unknown }).managedSourcesBehavior ?? null;
  const baseKey = JSON.stringify([
    safeSettings.availableModels ?? null,
    safeSettings.enforceAvailableModels ?? null,
    safeSettings.availableModelsMatch ?? null,
    safeSettings.deniedModels ?? null,
    managedSourcesBehavior,
    sortedEntries(safeSettings.modelOverrides),
    claudeModelEnvKey(safeSettings.env, isWindows, cwd),
    claudeModelAuthSettingsHash(safeSettings, isWindows, cwd),
    hasClaudeAuthHelper(safeSettings),
    hasClaudeSettingsCloudOrGateway(safeSettings, isWindows),
  ]);
  const fullEnvHash = claudeModelFullEnvHash(safeSettings.env, isWindows);
  return fullEnvHash === "empty" ? baseKey : `${baseKey}${HELPER_ENV_DIGEST_MARKER}${fullEnvHash}`;
}

function stripSettingsHelperEnvDigest(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const stripPart = (part: string) => {
    const idx = part.indexOf(HELPER_ENV_DIGEST_MARKER);
    return idx === -1 ? part : part.slice(0, idx);
  };
  if (key.startsWith("composite\0")) {
    const parts = key.slice("composite\0".length).split("\0").map(stripPart);
    // Keep composite envelope whenever customHome, rootLocal, or profileRoot contributed.
    return `composite\0${parts.join("\0")}`;
  }
  return stripPart(key);
}

function settingsKeyParts(key: string | undefined): ReadonlyArray<string> {
  const stripped = stripSettingsHelperEnvDigest(key);
  if (stripped === undefined) return [];
  return stripped.startsWith("composite\0")
    ? stripped.slice("composite\0".length).split("\0")
    : [stripped];
}

export function settingsKeyHasAuthHelper(key: string | undefined): boolean {
  return settingsKeyParts(key).some(
    (part) => part.endsWith(",true,true]") || part.endsWith(",true,false]"),
  );
}

function settingsKeyHasGatewayOrCloud(key: string | undefined): boolean {
  return settingsKeyParts(key).some((part) => part.endsWith(",true]"));
}

export const NO_CLAUDE_MODEL_SETTINGS_KEY = claudeModelSettingsKey({});

const decodeCustomHomeModelSettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.Struct({
      availableModels: Schema.optional(Schema.Array(Schema.String)),
      enforceAvailableModels: Schema.optional(Schema.Boolean),
      availableModelsMatch: Schema.optional(Schema.Literals(["prefix", "exact"])),
      deniedModels: Schema.optional(Schema.Array(Schema.String)),
      managedSourcesBehavior: Schema.optional(Schema.Unknown),
      modelOverrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      apiKeyHelper: Schema.optional(Schema.String),
      awsCredentialExport: Schema.optional(Schema.String),
      awsAuthRefresh: Schema.optional(Schema.String),
      gcpAuthRefresh: Schema.optional(Schema.String),
      forceLoginMethod: Schema.optional(Schema.String),
      forceLoginOrgUUID: Schema.optional(
        Schema.Union([Schema.String, Schema.Array(Schema.String)]),
      ),
      forceLoginGatewayUrl: Schema.optional(Schema.String),
      allowedProviders: Schema.optional(Schema.Array(Schema.String)),
      env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
);

const MAX_CLAUDE_MODEL_SETTINGS_FILE_BYTES = 1024 * 1024;

export const resolveClaudeModelSettingsKey = Effect.fn("resolveClaudeModelSettingsKey")(function* (
  settingSources: ReadonlyArray<SettingSource>,
  cwd: string | null,
  customHomeConfigDir?: string,
  isWindows = false,
  profileRoot?: string,
  customRemoteSettingsDir?: string,
) {
  // The SDK reads the host's user settings, but live Claude reads the custom profile's
  // settings and can still load its remote-settings.json when the user source is excluded.
  const platform = yield* HostProcess.Platform;
  let customHomeKey: string | undefined;
  const effectiveRemoteDir = customRemoteSettingsDir ?? customHomeConfigDir;
  if (customHomeConfigDir !== undefined || effectiveRemoteDir !== undefined) {
    const path = yield* Path.Path;
    const readCustomFileKey = Effect.fnUntraced(function* (dir: string, fileName: string) {
      const fileRead = yield* Effect.promise(() =>
        readBoundedRegularFileDetailed(
          path.join(dir, fileName),
          MAX_CLAUDE_MODEL_SETTINGS_FILE_BYTES,
        ),
      );
      if (fileRead.status === "not-found") {
        return { ok: true as const, key: undefined };
      }
      if (fileRead.status !== "ok") {
        return { ok: false as const, key: undefined };
      }
      return yield* decodeCustomHomeModelSettings(fileRead.content).pipe(
        Effect.map((settings) => ({
          ok: true as const,
          key: claudeModelSettingsKey(settings as ClaudeSdkSettings, isWindows, cwd),
        })),
        Effect.orElseSucceed(() => ({ ok: false as const, key: undefined })),
      );
    });
    const settingsResult =
      customHomeConfigDir !== undefined
        ? yield* readCustomFileKey(customHomeConfigDir, "settings.json")
        : { ok: true as const, key: undefined };
    if (!settingsResult.ok) return undefined;
    // S324 + S338: Include custom-profile `remote-settings.json` (server-managed model policy)
    // alongside `settings.json` so remote policy updates invalidate host and workspace routes.
    const remoteSettingsResult =
      effectiveRemoteDir !== undefined
        ? yield* readCustomFileKey(effectiveRemoteDir, "remote-settings.json")
        : { ok: true as const, key: undefined };
    if (!remoteSettingsResult.ok) return undefined;
    const userPart =
      settingsResult.key !== undefined && settingsResult.key !== NO_CLAUDE_MODEL_SETTINGS_KEY
        ? settingsResult.key
        : undefined;
    const remotePart =
      remoteSettingsResult.key !== undefined &&
      remoteSettingsResult.key !== NO_CLAUDE_MODEL_SETTINGS_KEY
        ? remoteSettingsResult.key
        : undefined;
    if (userPart !== undefined && remotePart !== undefined) {
      customHomeKey = `remote\0${remotePart}\0user\0${userPart}`;
    } else if (remotePart !== undefined) {
      customHomeKey = `remote\0${remotePart}`;
    } else if (userPart !== undefined) {
      customHomeKey = userPart;
    }
  }
  // The SDK reads the local file from cwd, Claude Code from the main checkout's root. When that
  // root file touches model settings (and `"local"` is included in `settingSources`), include its
  // fingerprint in a distinct composite key so host-route matching still rejects it while
  // workspace-route caching invalidates on edits.
  const localDirectory =
    settingSources.includes("local") && cwd !== null
      ? yield* claudeLocalSettingsDirectory(cwd)
      : null;
  if (localDirectory === undefined) return undefined;
  const sources = yield* preflightClaudeSettingsSources({
    settingSources,
    cwd,
    localDirectory,
    includeUserSource: customHomeConfigDir === undefined,
    platform: isWindows ? "win32" : platform === "win32" ? "linux" : platform,
    timeoutMs: 2_000,
  });
  if (sources === undefined) return undefined;
  let rootLocalKey: string | undefined;
  if (localDirectory !== null && localDirectory !== cwd) {
    const rootLocalOutcome = yield* resolveClaudeSettingsOffMainThread(
      { cwd: localDirectory, settingSources: ["local"] },
      2_000,
    ).pipe(
      Effect.map((resolved) => ({
        ok: true as const,
        settings: resolved.sources.find(({ source }) => source === "local")?.settings,
      })),
      Effect.orElseSucceed(() => ({ ok: false as const, settings: undefined })),
    );
    if (!rootLocalOutcome.ok || (sources.rootLocal && rootLocalOutcome.settings === undefined)) {
      return undefined;
    }
    const candidate = claudeModelSettingsKey(rootLocalOutcome.settings ?? {}, isWindows, cwd);
    if (candidate !== NO_CLAUDE_MODEL_SETTINGS_KEY) {
      rootLocalKey = candidate;
    }
  }
  const effectiveKey = yield* resolveClaudeSettingsOffMainThread(
    {
      ...(cwd === null ? {} : { cwd }),
      settingSources: [...settingSources],
    },
    2_000,
  ).pipe(
    Effect.map((resolved) => {
      for (const expected of sources.expected) {
        if (
          !resolved.sources.some(
            ({ source, policyOrigin }) =>
              source === expected && (source !== "managed" || policyOrigin === "file"),
          )
        )
          return undefined;
      }
      return claudeModelSettingsKey(resolved.effective, isWindows, cwd);
    }),
    Effect.orElseSucceed(() => undefined),
  );
  if (effectiveKey === undefined) return undefined;
  // S215: When `CLAUDE_CONFIG_DIR` is cwd-relative, two directories can hold different saved
  // credentials even when their `settings.json` files are empty or missing; anchor the resolved
  // profile root in the composite key so host/workspace routes never cross credential roots.
  let profileRootKey: string | undefined;
  if (profileRoot !== undefined) {
    const fileSystem = yield* FileSystem.FileSystem;
    const normalizedRoot = yield* fileSystem
      .realPath(profileRoot)
      .pipe(Effect.orElseSucceed(() => profileRoot));
    profileRootKey = `profile:${isWindows ? normalizedRoot.toLowerCase() : normalizedRoot}`;
  }
  if (rootLocalKey === undefined && customHomeKey === undefined && profileRootKey === undefined) {
    return effectiveKey;
  }
  return `composite\0${customHomeKey ?? ""}\0${rootLocalKey ?? ""}\0${effectiveKey}${profileRootKey === undefined ? "" : `\0${profileRootKey}`}`;
});

type ReportedModel = Pick<ClaudeModelInfo, "value" | "resolvedModel">;

export interface ClaudeWorkspaceModelProbeResult {
  readonly models: ReadonlyArray<ReportedModel>;
  readonly apiProvider?: string | undefined;
  readonly gatewayDiscoveryActive?: boolean | undefined;
  readonly gatewayDiscoveryGraceMs?: number | undefined;
}

type InFlightProbeOutcome =
  | {
      readonly _tag: "completed";
      readonly probe: ClaudeWorkspaceModelProbeResult | undefined;
      readonly generation: number;
    }
  | { readonly _tag: "interrupted" }
  | { readonly _tag: "settings-changed" };

/**
 * Claude Code's reported model ids, applied to a turn only where its cwd resolves model settings
 * as the probe's cwd did. `settle` releases turns waiting for the first probe, whatever its outcome.
 */
export const makeClaudeCodeModelRoutes = Effect.fn("makeClaudeCodeModelRoutes")(function* (
  settingsKey: (
    cwd: string | null,
    settingSourcesOverride?: ReadonlyArray<SettingSource>,
    effectiveEnvOverride?: Readonly<Record<string, string | undefined>>,
  ) => Effect.Effect<string | undefined>,
  probeCwd: string,
  options?: {
    readonly probeEnv?: Readonly<Record<string, string | undefined>>;
    readonly isWindows?: boolean;
    readonly probeWorkspaceModels?: (
      cwd: string | null,
      effectiveEnv: Readonly<Record<string, string | undefined>>,
      settingSourcesOverride?: ReadonlyArray<SettingSource>,
      launchSettingsOverride?: ClaudeSdkSettings,
      canLaunch?: Effect.Effect<boolean>,
    ) => Effect.Effect<ClaudeWorkspaceModelProbeResult | "launch-rejected" | undefined>;
  },
) {
  const isWindows = options?.isWindows === true;
  const probeEnvKey =
    options?.probeEnv === undefined
      ? undefined
      : claudeModelEnvKey(options.probeEnv, isWindows, probeCwd);
  const probeAuthEnvHash =
    options?.probeEnv === undefined
      ? undefined
      : claudeModelAuthEnvHash(options.probeEnv, isWindows, probeCwd);
  const probeFullEnvHash =
    options?.probeEnv === undefined
      ? undefined
      : claudeModelFullEnvHash(options.probeEnv, isWindows);
  const probeCloudBackend = isClaudeCloudBackendEnabled(options?.probeEnv, isWindows);
  const workspaceRouteCache = new Map<
    string,
    {
      readonly probe: ClaudeWorkspaceModelProbeResult | undefined;
      readonly expiresAtMs: number;
    }
  >();
  const inFlightProbes = new Map<string, Deferred.Deferred<InFlightProbeOutcome>>();
  const firstProbeSettled = yield* Deferred.make<void>();
  const EMPTY_REPORTED = {
    models: [] as ReadonlyArray<ReportedModel>,
    settingsKey: undefined as string | undefined,
    launchSettingsKey: NO_CLAUDE_MODEL_SETTINGS_KEY,
  };
  const reported = yield* Ref.make<{
    readonly models: ReadonlyArray<ReportedModel>;
    readonly settingsKey: string | undefined;
    readonly launchSettingsKey: string;
  }>(EMPTY_REPORTED);
  let invalidationGeneration = 0;
  const invalidate = Effect.gen(function* () {
    // S301: Bump generation and detach in-flight workspace probes so an old-account probe
    // cannot repopulate the cleared cache or satisfy a new-account waiter.
    invalidationGeneration += 1;
    yield* Ref.set(reported, EMPTY_REPORTED);
    workspaceRouteCache.clear();
    const pending = [...inFlightProbes.values()];
    inFlightProbes.clear();
    for (const deferred of pending) {
      yield* Deferred.succeed(deferred, { _tag: "interrupted" });
    }
  });
  return {
    invalidate,
    record: Effect.fn("ClaudeCodeModelRoutes.record")(function* (
      models: ReadonlyArray<ReportedModel>,
      probeLaunchSettings?: ClaudeSdkSettings,
      expectedSettingsKey?: string | undefined,
      validateExpectedKey = false,
      expectedGeneration?: number,
    ) {
      // S349: Capture invalidationGeneration before awaiting settings I/O so an in-flight host
      // capability refresh cannot republish routes after an account-switch or sign-out invalidation.
      const recordGeneration = expectedGeneration ?? invalidationGeneration;
      const capturedSettingsKey = yield* settingsKey(probeCwd);
      if (invalidationGeneration !== recordGeneration) {
        return;
      }
      // S290: If settings changed (or became unreadable) while the host capability probe was in
      // flight, discard the stale report so routes from settings A are never stamped under B.
      if (
        validateExpectedKey &&
        (expectedSettingsKey === undefined ||
          capturedSettingsKey === undefined ||
          capturedSettingsKey !== expectedSettingsKey)
      ) {
        yield* invalidate;
        return;
      }
      if (invalidationGeneration !== recordGeneration) {
        return;
      }
      yield* Ref.set(reported, {
        models,
        settingsKey: capturedSettingsKey,
        launchSettingsKey: claudeModelSettingsKey(probeLaunchSettings ?? {}, isWindows, probeCwd),
      });
    }),
    currentGeneration: Effect.sync(() => invalidationGeneration),
    settle: Deferred.succeed(firstProbeSettled, undefined).pipe(Effect.asVoid),
    route: Effect.fn("ClaudeCodeModelRoutes.route")(function* (
      base: ClaudeModelCatalog,
      cwd: string | null,
      launchSettings?: ClaudeSdkSettings,
      effectiveEnv?: Readonly<Record<string, string | undefined>>,
      settingSourcesOverride?: ReadonlyArray<SettingSource>,
      canLaunch?: Effect.Effect<boolean>,
    ) {
      // Leave room for the sequential version and capability probes before falling back once;
      // an expired wait counts as settled so later calls do not wait again.
      yield* Deferred.await(firstProbeSettled).pipe(
        Effect.timeoutOption("2 minutes"),
        Effect.andThen(Deferred.succeed(firstProbeSettled, undefined)),
      );
      const launchSettingsKey = claudeModelSettingsKey(launchSettings ?? {}, isWindows, cwd);
      const unroutedReason =
        "Workspace environment changed Claude backend model routing, and matching backend model routes could not be resolved for this workspace.";
      const hostUnroutedReason =
        "Claude backend did not report this model as available for the active account/configuration.";

      // S330 + S339 + S372: Bound retries from the top whenever invalidation or mid-probe settings
      // edits happen so waiters and owners recompute fresh fingerprints instead of reusing stale keys.
      const MAX_ROUTE_ATTEMPTS = 3;
      for (let attempt = 0; attempt < MAX_ROUTE_ATTEMPTS; attempt += 1) {
        const routeGeneration = invalidationGeneration;
        const {
          models,
          settingsKey: probeKey,
          launchSettingsKey: probeLaunchSettingsKey,
        } = yield* Ref.get(reported);
        // R66: Bound settings filesystem reads inside routing so a stalled mount cannot hang
        // callers holding installation-gate permits, while preserving healthy cold SDK probes.
        const maybeCurrentSettingsKey = yield* settingsKey(
          cwd,
          settingSourcesOverride,
          effectiveEnv,
        ).pipe(Effect.timeoutOption("2 seconds"));
        const currentSettingsKey = Option.getOrUndefined(maybeCurrentSettingsKey);
        if (invalidationGeneration !== routeGeneration && attempt + 1 < MAX_ROUTE_ATTEMPTS) {
          continue;
        }
        const authHelperActive =
          hasClaudeAuthHelper(launchSettings) ||
          settingsKeyHasAuthHelper(currentSettingsKey) ||
          settingsKeyHasAuthHelper(probeKey) ||
          settingsKeyHasAuthHelper(probeLaunchSettingsKey);
        const effectiveLaunchKey = authHelperActive
          ? launchSettingsKey
          : stripSettingsHelperEnvDigest(launchSettingsKey)!;
        const effectiveProbeLaunchKey = authHelperActive
          ? probeLaunchSettingsKey
          : stripSettingsHelperEnvDigest(probeLaunchSettingsKey)!;
        const effectiveCurrentSettingsKey = authHelperActive
          ? currentSettingsKey
          : stripSettingsHelperEnvDigest(currentSettingsKey);
        const effectiveProbeSettingsKey = authHelperActive
          ? probeKey
          : stripSettingsHelperEnvDigest(probeKey);
        const hasModelLaunchSettings = effectiveLaunchKey !== NO_CLAUDE_MODEL_SETTINGS_KEY;
        const launchSettingsChanged = effectiveLaunchKey !== effectiveProbeLaunchKey;
        if (
          launchSettingsChanged &&
          (options?.probeWorkspaceModels === undefined || effectiveEnv === undefined) &&
          probeEnvKey !== undefined
        ) {
          // Without a workspace probe capable of evaluating launch `--settings`, model- or
          // auth-affecting `--settings` overrides cannot safely reuse host routes or raw slugs.
          return { ...base, unroutedBackendReason: unroutedReason };
        }
        const routed = models.length > 0 ? withClaudeWorkspaceModelRoutes(base, models) : base;
        const effectiveEnvKey =
          probeEnvKey !== undefined && effectiveEnv !== undefined
            ? claudeModelEnvKey(effectiveEnv, isWindows, cwd)
            : undefined;
        const effectiveAuthEnvHash =
          probeAuthEnvHash !== undefined && effectiveEnv !== undefined
            ? claudeModelAuthEnvHash(effectiveEnv, isWindows, cwd)
            : undefined;
        const effectiveFullEnvHash =
          effectiveEnv !== undefined && (authHelperActive || currentSettingsKey === undefined)
            ? claudeModelFullEnvHash(effectiveEnv, isWindows)
            : undefined;
        const envDiverged = effectiveEnvKey !== undefined && effectiveEnvKey !== probeEnvKey;
        const helperEnvDiverged =
          authHelperActive &&
          probeFullEnvHash !== undefined &&
          effectiveFullEnvHash !== undefined &&
          effectiveFullEnvHash !== probeFullEnvHash;
        const authEnvDiverged =
          (effectiveAuthEnvHash !== undefined && effectiveAuthEnvHash !== probeAuthEnvHash) ||
          helperEnvDiverged;
        const settingsDiverged =
          options?.probeWorkspaceModels !== undefined &&
          effectiveEnv !== undefined &&
          (effectiveCurrentSettingsKey === undefined ||
            (effectiveProbeSettingsKey !== undefined
              ? effectiveCurrentSettingsKey !== effectiveProbeSettingsKey
              : effectiveCurrentSettingsKey !== NO_CLAUDE_MODEL_SETTINGS_KEY));
        const launchSettingsDiverged =
          launchSettingsChanged &&
          options?.probeWorkspaceModels !== undefined &&
          effectiveEnv !== undefined;
        const probeCandidateEnv = effectiveEnv ?? options?.probeEnv;
        const mergedEffectiveEnv: Record<string, string | undefined> = { ...probeCandidateEnv };
        if (isPlainRecord(launchSettings?.env)) {
          for (const [rawKey, rawValue] of Object.entries(launchSettings.env)) {
            if (typeof rawValue !== "string") continue;
            if (isWindows) {
              const target = rawKey.toUpperCase();
              for (const existingKey of Object.keys(mergedEffectiveEnv)) {
                if (existingKey.toUpperCase() === target) delete mergedEffectiveEnv[existingKey];
              }
            }
            mergedEffectiveEnv[rawKey] = rawValue;
          }
        }
        const effectiveCloudBackend = isClaudeCloudBackendEnabled(mergedEffectiveEnv, isWindows);
        const effectiveHasGateway = hasClaudeGatewayOverride(mergedEffectiveEnv, isWindows);
        // S276: Settings-only gateways/cloud flags count toward the discovery guard even when
        // process env has no cloud/gateway variables.
        const settingsGatewayOrCloudActive =
          settingsKeyHasGatewayOrCloud(effectiveCurrentSettingsKey) ||
          settingsKeyHasGatewayOrCloud(effectiveProbeSettingsKey) ||
          settingsKeyHasGatewayOrCloud(effectiveLaunchKey) ||
          settingsKeyHasGatewayOrCloud(effectiveProbeLaunchKey);
        // S275 + S291: If the host probe failed, returned no usable routes, OR could not fingerprint
        // its settings (`effectiveProbeSettingsKey === undefined`) while a cloud backend or gateway
        // is active (in env or settings), run bounded workspace discovery and mark bundled
        // selections unroutable rather than falling through to raw bundled slugs.
        const hostRoutesUsable = routed !== base && effectiveProbeSettingsKey !== undefined;
        const unchangedCloudNeedsDiscovery =
          !hostRoutesUsable &&
          (effectiveCloudBackend ||
            effectiveHasGateway ||
            probeCloudBackend ||
            settingsGatewayOrCloudActive);
        if (
          envDiverged ||
          authEnvDiverged ||
          settingsDiverged ||
          launchSettingsDiverged ||
          unchangedCloudNeedsDiscovery
        ) {
          const settingsTouchModelRouting =
            effectiveCurrentSettingsKey === undefined ||
            effectiveCurrentSettingsKey !== NO_CLAUDE_MODEL_SETTINGS_KEY ||
            (effectiveProbeSettingsKey !== undefined &&
              effectiveCurrentSettingsKey !== effectiveProbeSettingsKey);
          const needsWorkspaceRoutes =
            effectiveCloudBackend ||
            effectiveHasGateway ||
            probeCloudBackend ||
            settingsGatewayOrCloudActive ||
            routed !== base ||
            authEnvDiverged ||
            launchSettingsDiverged ||
            settingsTouchModelRouting;
          if (!needsWorkspaceRoutes) return base;
          const activeUnroutedReason =
            unchangedCloudNeedsDiscovery &&
            !envDiverged &&
            !authEnvDiverged &&
            !settingsDiverged &&
            !launchSettingsDiverged
              ? hostUnroutedReason
              : unroutedReason;
          // R67: An inconclusive settings read (`effectiveCurrentSettingsKey === undefined`) cannot
          // prove settings stayed unchanged across a workspace probe or safely share an unknown-key
          // single-flight entry; fail closed to the unrouted catalog instead of probing/sharing.
          if (effectiveCurrentSettingsKey === undefined) {
            return { ...base, unroutedBackendReason: activeUnroutedReason };
          }
          if (options?.probeWorkspaceModels !== undefined && probeCandidateEnv !== undefined) {
            const authEnvHash =
              effectiveAuthEnvHash ?? claudeModelAuthEnvHash(probeCandidateEnv, isWindows, cwd);
            const helperEnvDigest = effectiveFullEnvHash ?? "";
            const sourcesKey =
              settingSourcesOverride === undefined ? "default" : settingSourcesOverride.join(",");
            const cacheKey = `${cwd ?? ""}\0${effectiveEnvKey ?? probeEnvKey ?? ""}\0${authEnvHash}\0${helperEnvDigest}\0${sourcesKey}\0${effectiveCurrentSettingsKey}\0${effectiveLaunchKey}`;
            const shouldForwardLaunchSettings =
              hasModelLaunchSettings ||
              (authHelperActive && hasNonEmptySettingsEnv(launchSettings));
            const probeAttempt = yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                while (true) {
                  const nowMs = yield* Clock.currentTimeMillis;
                  const cached = workspaceRouteCache.get(cacheKey);
                  if (cached !== undefined && nowMs < cached.expiresAtMs) {
                    return { _tag: "resolved" as const, probe: cached.probe };
                  }
                  const existingInFlight = inFlightProbes.get(cacheKey);
                  if (existingInFlight !== undefined) {
                    // S372: Snapshot generation before awaiting an in-flight probe so an old-account
                    // result cannot be accepted after invalidation ran while detached.
                    const waiterGeneration = invalidationGeneration;
                    const outcome = yield* restore(Deferred.await(existingInFlight));
                    if (
                      outcome._tag === "completed" &&
                      invalidationGeneration === waiterGeneration &&
                      outcome.generation === waiterGeneration
                    ) {
                      return { _tag: "resolved" as const, probe: outcome.probe };
                    }
                    if (
                      outcome._tag === "settings-changed" ||
                      invalidationGeneration !== waiterGeneration
                    ) {
                      // S330 + S372: Recompute fingerprint/cacheKey from the top on settings drift
                      // or invalidation instead of retrying under the stale key.
                      return { _tag: "retry-outer" as const };
                    }
                    // Previous owner was interrupted before finishing; retry so a still-active
                    // waiter takes ownership instead of observing a spurious discovery failure.
                    continue;
                  }
                  const probeGeneration = invalidationGeneration;
                  const deferred = Deferred.makeUnsafe<InFlightProbeOutcome>();
                  inFlightProbes.set(cacheKey, deferred);
                  return yield* restore(
                    options.probeWorkspaceModels!(
                      cwd,
                      probeCandidateEnv,
                      settingSourcesOverride,
                      shouldForwardLaunchSettings ? launchSettings : undefined,
                      canLaunch,
                    ),
                  ).pipe(
                    Effect.flatMap((probeResult) =>
                      Effect.gen(function* () {
                        // A rejected owner does not tell us anything about the backend. Wake
                        // waiters to probe with their own approval, just as on invalidation.
                        if (
                          probeResult === "launch-rejected" ||
                          invalidationGeneration !== probeGeneration
                        ) {
                          if (inFlightProbes.get(cacheKey) === deferred) {
                            inFlightProbes.delete(cacheKey);
                          }
                          yield* Deferred.succeed(deferred, { _tag: "interrupted" });
                          return { _tag: "resolved" as const, probe: undefined };
                        }
                        // S311 + S367: Re-read workspace settings inside `restore(...)` so a
                        // mid-probe A->B edit cannot cache B's routes under A's key AND slow I/O
                        // remains interruptible by caller timeouts.
                        const postProbeSettingsKey = Option.getOrUndefined(
                          yield* restore(
                            settingsKey(cwd, settingSourcesOverride, effectiveEnv).pipe(
                              Effect.timeoutOption("2 seconds"),
                            ),
                          ),
                        );
                        const completedAtMs = yield* Clock.currentTimeMillis;
                        // S328: Recheck invalidation generation right at cache publication, AFTER
                        // awaiting post-probe settings I/O and clock reads.
                        if (invalidationGeneration !== probeGeneration) {
                          if (inFlightProbes.get(cacheKey) === deferred) {
                            inFlightProbes.delete(cacheKey);
                          }
                          yield* Deferred.succeed(deferred, { _tag: "interrupted" });
                          return { _tag: "resolved" as const, probe: undefined };
                        }
                        const effectivePostProbeSettingsKey = authHelperActive
                          ? postProbeSettingsKey
                          : stripSettingsHelperEnvDigest(postProbeSettingsKey);
                        // R67: Require BOTH pre- and post-probe fingerprints to be verified and
                        // equal before caching or distributing a probe result.
                        const settingsUnverifiedOrChanged =
                          effectiveCurrentSettingsKey === undefined ||
                          effectivePostProbeSettingsKey === undefined ||
                          effectivePostProbeSettingsKey !== effectiveCurrentSettingsKey;
                        const canCacheProbe = !settingsUnverifiedOrChanged;
                        if (canCacheProbe) {
                          if (workspaceRouteCache.size >= WORKSPACE_ROUTE_CACHE_CAP) {
                            const oldest = workspaceRouteCache.keys().next().value;
                            if (oldest !== undefined) workspaceRouteCache.delete(oldest);
                          }
                          const routedPreview =
                            probeResult !== undefined && probeResult.models.length > 0
                              ? withClaudeWorkspaceModelRoutes(base, probeResult.models)
                              : base;
                          const gatewayDiscoveryEnabled =
                            probeResult?.gatewayDiscoveryActive === true ||
                            isClaudeEnvTruthy(
                              lookupClaudeRoutingEnv(
                                mergedEffectiveEnv,
                                "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
                                isWindows,
                              ),
                            );
                          // Bound successful entries with a finite TTL so backend/account/remote-policy
                          // changes eventually refresh; when background gateway discovery is still in
                          // flight, expire right after its grace window so fresh routes are picked up (S222).
                          const cacheableSuccess =
                            effectiveCurrentSettingsKey !== undefined &&
                            probeResult !== undefined &&
                            probeResult.models.length > 0 &&
                            !gatewayDiscoveryEnabled &&
                            routedPreview !== base;
                          const ttlMs = cacheableSuccess
                            ? WORKSPACE_ROUTE_SUCCESS_TTL_MS
                            : probeResult?.gatewayDiscoveryActive === true &&
                                probeResult.gatewayDiscoveryGraceMs !== undefined
                              ? Math.min(
                                  WORKSPACE_ROUTE_FAILURE_TTL_MS,
                                  Math.max(0, probeResult.gatewayDiscoveryGraceMs),
                                )
                              : WORKSPACE_ROUTE_FAILURE_TTL_MS;
                          workspaceRouteCache.set(cacheKey, {
                            probe: probeResult,
                            expiresAtMs: completedAtMs + ttlMs,
                          });
                        }
                        if (inFlightProbes.get(cacheKey) === deferred) {
                          inFlightProbes.delete(cacheKey);
                        }
                        if (settingsUnverifiedOrChanged) {
                          // S330 + R67: Do not return a stale/unverified probe to the owner or
                          // waiters; wake waiters to recompute fresh fingerprints and retry.
                          yield* Deferred.succeed(deferred, { _tag: "settings-changed" });
                          return { _tag: "retry-outer" as const };
                        }
                        yield* Deferred.succeed(deferred, {
                          _tag: "completed",
                          probe: probeResult,
                          generation: probeGeneration,
                        });
                        return { _tag: "resolved" as const, probe: probeResult };
                      }),
                    ),
                    Effect.onExit((exit) =>
                      Exit.isSuccess(exit)
                        ? Effect.void
                        : Effect.sync(() => {
                            if (inFlightProbes.get(cacheKey) === deferred) {
                              inFlightProbes.delete(cacheKey);
                            }
                          }).pipe(
                            Effect.andThen(
                              Deferred.succeed(
                                deferred,
                                Cause.hasInterruptsOnly(exit.cause)
                                  ? { _tag: "interrupted" }
                                  : {
                                      _tag: "completed",
                                      probe: undefined,
                                      generation: probeGeneration,
                                    },
                              ),
                            ),
                          ),
                    ),
                  );
                }
              }),
            );
            if (probeAttempt._tag === "retry-outer") {
              if (attempt + 1 < MAX_ROUTE_ATTEMPTS) continue;
              return { ...base, unroutedBackendReason: activeUnroutedReason };
            }
            const workspaceProbe = probeAttempt.probe;
            if (workspaceProbe !== undefined && workspaceProbe.models.length > 0) {
              const combinedRouted = withClaudeWorkspaceModelRoutes(base, workspaceProbe.models);
              // Never infer restriction-free from `firstParty` or `currentSettingsKey`: managed
              // policies, org restrictions, or account tiers can omit individual bundled models, so
              // route only models explicitly reported by the workspace probe.
              if (combinedRouted !== base) {
                return { ...combinedRouted, unroutedBackendReason: activeUnroutedReason };
              }
            }
          }
          return { ...base, unroutedBackendReason: activeUnroutedReason };
        }
        const backendRequiresExplicitRoute =
          effectiveCloudBackend ||
          effectiveHasGateway ||
          probeCloudBackend ||
          settingsGatewayOrCloudActive ||
          routed !== base;
        if (launchSettingsChanged) {
          return backendRequiresExplicitRoute
            ? { ...base, unroutedBackendReason: unroutedReason }
            : base;
        }
        // S339 + R56: Recheck invalidationGeneration after settings I/O before returning host routes
        // so a concurrent account invalidation cannot leak old-account routes via the fast path, and
        // never fall through to an unrouted gateway/cloud slug when retries are exhausted.
        if (invalidationGeneration !== routeGeneration) {
          if (attempt + 1 < MAX_ROUTE_ATTEMPTS) continue;
          return backendRequiresExplicitRoute
            ? { ...base, unroutedBackendReason: hostUnroutedReason }
            : base;
        }
        // Project settings can point an alias at another model, so routes hold only where the
        // cwd resolves the same model settings as the probe's. Preserve unreported-model restriction
        // whenever the host probe explicitly reported models (S218).
        if (routed === base || effectiveProbeSettingsKey === undefined) return base;
        return effectiveCurrentSettingsKey === effectiveProbeSettingsKey
          ? { ...routed, unroutedBackendReason: hostUnroutedReason }
          : base;
      }
      return { ...base, unroutedBackendReason: unroutedReason };
    }),
  };
});
